"""
Módulo B - Servicio de Dominio Transaccional (Python / FastAPI)

Unidad 3: servicio *stateless* replicado (modulo-b-1..3) detrás de los
balanceadores internos. No guarda estado en memoria ni en disco: toda la
información vive en el clúster PostgreSQL gestionado por Patroni.

Alta disponibilidad hacia la base de datos:
  * Cadena de conexión multi-host de libpq (pg-1,pg-2). Para escrituras se usa
    target_session_attrs=read-write, por lo que libpq se conecta siempre al
    nodo que Patroni haya promovido como primario, sin reiniciar el servicio.
  * Lecturas del historial con target_session_attrs=prefer-standby (lectura
    distribuida en la réplica).
  * Reintentos con backoff exponencial ante errores transitorios (failover).
  * Escritura idempotente (ON CONFLICT DO NOTHING) para que los reintentos del
    gateway no dupliquen transacciones.

Escalabilidad: tabla `transacciones` con particionamiento declarativo
PARTITION BY RANGE (fecha_creacion), particiones mensuales + DEFAULT.
"""

import json
import os
import socket
import threading
import time
import urllib.request
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Optional

import psycopg2
import psycopg2.errors
import psycopg2.extras
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

NODE_ID = os.getenv("NODE_ID", socket.gethostname())
PG_HOSTS = [h.strip() for h in os.getenv("PG_HOSTS", "pg-1,pg-2").split(",") if h.strip()]
PG_PORT = os.getenv("PG_PORT", "5432")
PG_DB = os.getenv("PG_DB", "banco_db")
PG_USER = os.getenv("PG_USER", "admin")
PG_PASSWORD = os.getenv("PG_PASSWORD", "password123")
PG_CONNECT_TIMEOUT = int(os.getenv("PG_CONNECT_TIMEOUT", "2"))
DB_MAX_INTENTOS = int(os.getenv("DB_MAX_INTENTOS", "3"))
DB_BACKOFF_BASE = float(os.getenv("DB_BACKOFF_BASE", "0.3"))
PATRONI_URLS = [u.strip() for u in os.getenv(
    "PATRONI_URLS", "http://pg-1:8008,http://pg-2:8008").split(",") if u.strip()]
ETCD_URLS = [u.strip() for u in os.getenv(
    "ETCD_URLS", "http://etcd-1:2379,http://etcd-2:2379,http://etcd-3:2379").split(",") if u.strip()]

# Errores tras los cuales tiene sentido reintentar (caída del primario,
# conmutación en curso, nodo recién degradado a réplica, etc.)
ERRORES_TRANSITORIOS = (
    psycopg2.OperationalError,
    psycopg2.InterfaceError,
    psycopg2.errors.ReadOnlySqlTransaction,
    psycopg2.errors.AdminShutdown,
    psycopg2.errors.CannotConnectNow,
)

_soporta_prefer_standby = True


def _dsn(target: str) -> str:
    puertos = ",".join([PG_PORT] * len(PG_HOSTS))
    return (
        f"host={','.join(PG_HOSTS)} port={puertos} dbname={PG_DB} user={PG_USER} "
        f"password={PG_PASSWORD} connect_timeout={PG_CONNECT_TIMEOUT} "
        f"target_session_attrs={target} application_name={NODE_ID}"
    )


def _conectar(target: str):
    global _soporta_prefer_standby
    if target == "prefer-standby" and not _soporta_prefer_standby:
        target = "any"
    try:
        return psycopg2.connect(_dsn(target))
    except psycopg2.ProgrammingError:
        # libpq < 14 no conoce prefer-standby: se degrada a "any".
        if target == "prefer-standby":
            _soporta_prefer_standby = False
            return psycopg2.connect(_dsn("any"))
        raise


def ejecutar(fn, target: str = "read-write", intentos: int = DB_MAX_INTENTOS):
    """Ejecuta fn(conn, cur) en una transacción con reintentos y backoff exponencial."""
    ultimo_error = None
    for intento in range(intentos):
        conn = None
        try:
            conn = _conectar(target)
            with conn:
                with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                    return fn(conn, cur)
        except ERRORES_TRANSITORIOS as e:
            ultimo_error = e
            if intento < intentos - 1:
                time.sleep(DB_BACKOFF_BASE * (2 ** intento))
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
    raise ultimo_error


DDL = """
CREATE TABLE IF NOT EXISTS transacciones (
    id_transaccion  UUID           NOT NULL,
    cuenta_origen   VARCHAR(100)   NOT NULL,
    monto           NUMERIC(14, 2) NOT NULL CHECK (monto > 0),
    tipo            VARCHAR(50)    NOT NULL,
    estado          VARCHAR(20)    NOT NULL,
    nodo_procesador VARCHAR(50)    NOT NULL,
    fecha_creacion  TIMESTAMPTZ    NOT NULL,
    PRIMARY KEY (id_transaccion, fecha_creacion)
) PARTITION BY RANGE (fecha_creacion);

CREATE TABLE IF NOT EXISTS transacciones_default PARTITION OF transacciones DEFAULT;

CREATE INDEX IF NOT EXISTS idx_tx_fecha  ON transacciones (fecha_creacion DESC);
CREATE INDEX IF NOT EXISTS idx_tx_cuenta ON transacciones (cuenta_origen);

CREATE OR REPLACE FUNCTION crear_particion_mensual(p_mes DATE) RETURNS TEXT AS $$
DECLARE
    inicio DATE := date_trunc('month', p_mes)::date;
    fin    DATE := (date_trunc('month', p_mes) + INTERVAL '1 month')::date;
    nombre TEXT := format('transacciones_%s', to_char(inicio, 'YYYY_MM'));
BEGIN
    IF to_regclass(nombre) IS NULL THEN
        EXECUTE format(
            'CREATE TABLE %I PARTITION OF transacciones FOR VALUES FROM (%L) TO (%L)',
            nombre, inicio, fin);
    END IF;
    RETURN nombre;
END;
$$ LANGUAGE plpgsql;
"""

SQL_PARTICIONES = """
SELECT crear_particion_mensual((date_trunc('month', now()) + make_interval(months => m))::date)
FROM generate_series(-1, 6) AS m;
"""


def _crear_esquema(conn, cur):
    # El candado evita que varias réplicas ejecuten el DDL al mismo tiempo.
    cur.execute("SELECT pg_advisory_xact_lock(424242)")
    cur.execute(DDL)
    cur.execute(SQL_PARTICIONES)
    return True


def inicializar_esquema(espera_max_s: int = 240):
    limite = time.time() + espera_max_s
    while True:
        try:
            ejecutar(_crear_esquema, "read-write", intentos=1)
            print(f"[{NODE_ID}] Esquema particionado verificado", flush=True)
            return
        except Exception as e:  # el clúster aún puede estar arrancando
            if time.time() > limite:
                print(f"[{NODE_ID}] No se pudo inicializar el esquema: {e}", flush=True)
                return
            print(f"[{NODE_ID}] Esperando primario PostgreSQL... ({e.__class__.__name__})", flush=True)
            time.sleep(3)


def _mantenimiento_particiones():
    # Crea por adelantado las particiones de los próximos meses.
    while True:
        time.sleep(6 * 3600)
        try:
            ejecutar(_crear_esquema, "read-write")
        except Exception as e:
            print(f"[{NODE_ID}] Mantenimiento de particiones falló: {e}", flush=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    threading.Thread(target=inicializar_esquema, daemon=True).start()
    threading.Thread(target=_mantenimiento_particiones, daemon=True).start()
    yield


app = FastAPI(title="Módulo B - Servicio de Dominio Transaccional", lifespan=lifespan)


class TransaccionInput(BaseModel):
    id_transaccion: Optional[uuid.UUID] = None
    cuenta_origen: str = Field(min_length=1, max_length=100)
    monto: float = Field(gt=0)
    tipo: str = Field(min_length=1, max_length=50)
    fecha_creacion: Optional[datetime] = None


def _fila_a_dict(fila):
    return {
        "id_transaccion": str(fila["id_transaccion"]),
        "cuenta_origen": fila["cuenta_origen"],
        "monto": float(fila["monto"]),
        "tipo": fila["tipo"],
        "estado": fila["estado"],
        "nodo_b": fila["nodo_procesador"],
        "timestamp": fila["fecha_creacion"].isoformat(),
    }


@app.post("/transacciones")
def crear_transaccion(tx: TransaccionInput):
    id_tx = tx.id_transaccion or uuid.uuid4()
    fecha = tx.fecha_creacion or datetime.now(timezone.utc)
    if fecha.tzinfo is None:
        fecha = fecha.replace(tzinfo=timezone.utc)

    def _insertar(conn, cur):
        cur.execute(
            """
            INSERT INTO transacciones
                (id_transaccion, cuenta_origen, monto, tipo, estado, nodo_procesador, fecha_creacion)
            VALUES (%s, %s, %s, %s, 'RECIBIDO', %s, %s)
            ON CONFLICT (id_transaccion, fecha_creacion) DO NOTHING
            RETURNING *, tableoid::regclass::text AS particion
            """,
            (str(id_tx), tx.cuenta_origen, tx.monto, tx.tipo, NODE_ID, fecha),
        )
        fila = cur.fetchone()
        duplicada = fila is None
        if duplicada:
            cur.execute(
                """SELECT *, tableoid::regclass::text AS particion FROM transacciones
                   WHERE id_transaccion = %s AND fecha_creacion = %s""",
                (str(id_tx), fecha),
            )
            fila = cur.fetchone()
        r = _fila_a_dict(fila)
        r.update({
            "particion_pg": fila["particion"],
            "pg_nodo": conn.info.host,
            "nodo_atendio": NODE_ID,
            "repetida_idempotente": duplicada,
        })
        return r

    try:
        return ejecutar(_insertar, "read-write")
    except ERRORES_TRANSITORIOS as e:
        raise HTTPException(status_code=503, detail=f"[{NODE_ID}] PostgreSQL no disponible: {e}")
    except psycopg2.Error as e:
        raise HTTPException(status_code=500, detail=f"[{NODE_ID}] Error en base relacional: {e}")


@app.get("/transacciones")
def listar_transacciones(limit: int = Query(50, ge=1, le=500), cuenta: Optional[str] = None):
    def _leer(conn, cur):
        if cuenta:
            cur.execute(
                """SELECT * FROM transacciones WHERE cuenta_origen = %s
                   ORDER BY fecha_creacion DESC LIMIT %s""", (cuenta, limit))
        else:
            cur.execute("SELECT * FROM transacciones ORDER BY fecha_creacion DESC LIMIT %s", (limit,))
        filas = [_fila_a_dict(f) for f in cur.fetchall()]
        cur.execute("SELECT pg_is_in_recovery() AS replica")
        es_replica = cur.fetchone()["replica"]
        return {
            "nodo_atendio": NODE_ID,
            "leido_desde": conn.info.host,
            "rol_nodo_lectura": "replica" if es_replica else "primario",
            "items": filas,
        }

    try:
        return ejecutar(_leer, "prefer-standby")
    except psycopg2.Error as e:
        raise HTTPException(status_code=503, detail=f"[{NODE_ID}] Lectura no disponible: {e}")


@app.get("/stats")
def estadisticas():
    def _stats(conn, cur):
        cur.execute(
            """SELECT tableoid::regclass::text AS particion, count(*) AS filas
               FROM transacciones GROUP BY 1 ORDER BY 1""")
        particiones = [{"particion": f["particion"], "filas": f["filas"]} for f in cur.fetchall()]
        cur.execute(
            """SELECT count(*) AS n FROM transacciones
               WHERE fecha_creacion > now() - INTERVAL '10 seconds'""")
        ultimos10 = cur.fetchone()["n"]
        cur.execute(
            """SELECT c.relname AS particion FROM pg_inherits i
               JOIN pg_class c ON c.oid = i.inhrelid
               JOIN pg_class p ON p.oid = i.inhparent
               WHERE p.relname = 'transacciones' ORDER BY 1""")
        definidas = [f["particion"] for f in cur.fetchall()]
        return {
            "nodo_atendio": NODE_ID,
            "pg_nodo": conn.info.host,
            "total": sum(p["filas"] for p in particiones),
            "tps_10s": round(ultimos10 / 10.0, 2),
            "particiones_con_datos": particiones,
            "particiones_definidas": definidas,
        }

    try:
        return ejecutar(_stats, "read-write")
    except psycopg2.Error as e:
        raise HTTPException(status_code=503, detail=f"[{NODE_ID}] Estadísticas no disponibles: {e}")


@app.get("/integridad")
def integridad(prefijo: str = Query(..., min_length=1, max_length=90)):
    """Cuenta transacciones de una corrida de pruebas (cuenta_origen con prefijo)."""
    patron = prefijo.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"

    def _contar(conn, cur):
        cur.execute(
            "SELECT count(*) AS n, count(DISTINCT id_transaccion) AS unicas "
            "FROM transacciones WHERE cuenta_origen LIKE %s", (patron,))
        f = cur.fetchone()
        return {"prefijo": prefijo, "filas": f["n"], "ids_unicos": f["unicas"], "pg_nodo": conn.info.host}

    try:
        return ejecutar(_contar, "read-write")
    except psycopg2.Error as e:
        raise HTTPException(status_code=503, detail=str(e))


def _get_json(url: str, timeout: float = 1.5):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


@app.get("/cluster")
def estado_cluster():
    """Estado del clúster Patroni (miembros, rol, lag, timeline) y del DCS etcd."""
    patroni, fuente, errores = None, None, []
    for url in PATRONI_URLS:
        try:
            patroni = _get_json(f"{url}/cluster")
            fuente = url
            break
        except Exception as e:
            errores.append(f"{url}: {e.__class__.__name__}")

    etcd = []
    for url in ETCD_URLS:
        nombre = url.split("//")[-1].split(":")[0]
        try:
            sano = str(_get_json(f"{url}/health", 1.0).get("health")) == "true"
        except Exception:
            sano = False
        etcd.append({"nombre": nombre, "sano": sano})

    return {
        "nodo_atendio": NODE_ID,
        "fuente": fuente,
        "patroni": patroni,
        "errores": errores,
        "etcd": etcd,
    }


@app.get("/health")
def health():
    """Health check activo usado por HAProxy y Docker. Verifica proceso + conectividad a PostgreSQL."""
    try:
        conn = psycopg2.connect(_dsn("any"))
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT pg_is_in_recovery()")
                replica = cur.fetchone()[0]
            host = conn.info.host
        finally:
            conn.close()
        return {"status": "ok", "nodo": NODE_ID, "pg_nodo": host,
                "pg_rol": "replica" if replica else "primario"}
    except Exception as e:
        return JSONResponse(status_code=503,
                            content={"status": "degradado", "nodo": NODE_ID, "error": str(e)})
