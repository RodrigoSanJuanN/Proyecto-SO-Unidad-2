# Documento de Arquitectura y Resiliencia — Entrega final Unidad 3

**Universidad de Talca · Facultad de Ingeniería · DCC — Sistemas Operativos y Distribuidos**
**Proyecto:** Nexo Bank — Alta Disponibilidad, Tolerancia a Fallos y Escalabilidad
**Fecha de entrega:** 9 de diciembre de 2026 · **Versión:** 3.0

| Nombre | Matrícula | Contacto |
|---|---|---|
| Francisco Caroca | 2024407033 | fcaroca24@alumnos.utalca.cl |
| Daniel Gutiérrez | 2024407005 | dagutierrez24@alumnos.utalca.cl |
| Rodrigo San Juan | 2024407040 | rsanjuan24@alumnos.utalca.cl |
| Paulo Silva | 2024407062 | pasilva22@alumnos.utalca.cl |

---

## 1. Introducción y descripción de la Arquitectura Extendida

### 1.1 Propósito del sistema

El sistema simula un motor de transacciones bancarias en tiempo real. Un cliente
(desde la consola web *Nexo Bank Ops Center*) registra una operación; el sistema
la valida, la persiste con rigor transaccional en PostgreSQL y, en paralelo,
guarda una traza de auditoría con hash SHA-256 en MongoDB.

Respecto de la Unidad 2 (ecosistema políglota Node.js + Python + Go con una
instancia de cada componente), esta versión elimina los puntos únicos de falla
(SPOF), incorpora balanceo de carga con *health checks* activos, orquestación
automática de *failover* en ambas bases de datos, particionamiento de datos y
una interfaz gráfica de operación y monitoreo.

### 1.2 Componentes y tecnologías

| Componente | Rol | Tecnología | Réplicas | Justificación |
|---|---|---|---|---|
| Frontend SPA | Operación y monitoreo | HTML5/CSS3/JS vanilla servido por NGINX | 2 (`frontend-1/2`) | Sin dependencias, consume la API REST de forma asíncrona. |
| Balanceador externo | Entrada única, distribución hacia gateways y frontend | **HAProxy 2.9** | 1 (`lb-externo`) | Round Robin + health checks HTTP **activos** cada 2 s. |
| Módulo A — Gateway | Validación, orquestación B→C, reintentos, circuit breaker | Node.js 20 + Express | 2 (`gateway-1/2`) | E/S asíncrona, ideal para coordinar llamadas. |
| Balanceador interno | Distribución hacia réplicas B y C | **HAProxy 2.9** | 2 (`lb-interno-1/2`) | Pools independientes para B (:5000) y C (:6000), health checks activos. |
| Módulo B — Transaccional | Validar y persistir transacciones | Python 3.11 + FastAPI + psycopg2 | 3 (`modulo-b-1/2/3`) | Stateless; conexión multi-host a PostgreSQL. |
| Módulo C — Auditoría | Persistir trazas de auditoría | Go 1.22 + driver oficial MongoDB | 3 (`modulo-c-1/2/3`) | Stateless; driver con detección automática de primario. |
| BD 1 | Persistencia transaccional | PostgreSQL 15 + **Patroni 3.3** | 2 (`pg-1`, `pg-2`) | Primario-Réplica con replicación en streaming semi-síncrona. |
| DCS | Consenso para Patroni | **etcd 3.5** | 3 (`etcd-1/2/3`) | Quórum 2/3; evita *split-brain* en la elección de líder. |
| BD 2 | Auditoría | MongoDB 7 **Replica Set** `rs0` | 3 (`mongo-1/2/3`) | Elección automática de PRIMARY por mayoría. |

### 1.3 Diagrama de topología extendida

```mermaid
flowchart TB
  U([Cliente / Operador]) -->|HTTP :8080| LBE

  subgraph RF["Red frontend · nexo-frontend"]
    LBE["lb-externo · HAProxy<br/>Round Robin + /health"]
    F1[frontend-1 · NGINX SPA]
    F2[frontend-2 · NGINX SPA]
    LBE -->|"/"| F1 & F2
  end

  subgraph RG["Red gateway · nexo-gateway (internal)"]
    G1[gateway-1 · Node.js]
    G2[gateway-2 · Node.js]
    LI1["lb-interno-1 · HAProxy<br/>:5000 B · :6000 C"]
    LI2["lb-interno-2 · HAProxy<br/>:5000 B · :6000 C"]
  end
  LBE -->|"/api/*"| G1 & G2
  G1 & G2 -->|"reintento + backoff<br/>circuit breaker"| LI1 & LI2

  subgraph RA["Red aplicación · nexo-aplicacion (internal)"]
    B1[modulo-b-1 · FastAPI]
    B2[modulo-b-2 · FastAPI]
    B3[modulo-b-3 · FastAPI]
    C1[modulo-c-1 · Go]
    C2[modulo-c-2 · Go]
    C3[modulo-c-3 · Go]
  end
  LI1 & LI2 -->|be_modulo_b| B1 & B2 & B3
  LI1 & LI2 -->|be_modulo_c| C1 & C2 & C3

  subgraph RD["Red datos y replicación · nexo-datos (internal)"]
    subgraph PG["Clúster PostgreSQL (Patroni)"]
      P1[("pg-1<br/>Primary")]
      P2[("pg-2<br/>Sync standby")]
      P1 -. "streaming síncrono" .-> P2
    end
    subgraph ET["DCS etcd (quórum 2/3)"]
      E1[etcd-1] --- E2[etcd-2] --- E3[etcd-3]
    end
    subgraph MG["MongoDB Replica Set rs0"]
      M1[("mongo-1<br/>PRIMARY")]
      M2[("mongo-2<br/>SECONDARY")]
      M3[("mongo-3<br/>SECONDARY")]
      M1 -. oplog .-> M2 & M3
    end
    P1 & P2 <-->|"llave de líder (TTL 20 s)"| ET
  end
  B1 & B2 & B3 -->|"libpq multi-host<br/>target_session_attrs=read-write"| P1
  B1 & B2 & B3 -.->|"lecturas prefer-standby"| P2
  C1 & C2 & C3 -->|"w:majority"| M1
  C1 & C2 & C3 -.->|"secondaryPreferred"| M2 & M3
```

> El diagrama PlantUML/draw.io del primer avance sigue siendo válido; los
> cambios respecto de él son: tres réplicas (en vez de dos) para B y C, dos
> balanceadores internos y el clúster etcd explícito como DCS de Patroni.

### 1.4 Segmentación de redes

| Red Docker | Tipo | Contenedores | Propósito |
|---|---|---|---|
| `nexo-frontend` | bridge (con salida) | lb-externo, frontend-1/2 | Zona de entrada. Único punto con puertos publicados (8080 app/API, 8404 estadísticas HAProxy). |
| `nexo-gateway` | bridge **internal** | lb-externo, gateway-1/2, lb-interno-1/2 | Tráfico entre el balanceador externo, los gateways y los balanceadores internos. |
| `nexo-aplicacion` | bridge **internal** | lb-interno-1/2, modulo-b-1..3, modulo-c-1..3 | Comunicación privada hacia los microservicios. |
| `nexo-datos` | bridge **internal** | modulo-b/c, pg-1/2, etcd-1..3, mongo-1..3 | Persistencia y tráfico de replicación aislados. |

Los gateways **no** tienen acceso a la red de datos y el frontend **no** puede
alcanzar los microservicios: cada capa sólo ve a la siguiente. Las redes
`internal: true` no tienen salida a Internet.

### 1.5 Flujo de una transacción

1. La SPA envía `POST /api/transacciones` a `lb-externo`, que elige un gateway por Round Robin.
2. El gateway valida el JSON y genera `id_transaccion` (UUID) y `fecha_creacion` (claves de idempotencia).
3. Llama a `lb-interno-X:5000` → réplica B. B inserta con `ON CONFLICT DO NOTHING` en la partición mensual correspondiente del **primario** PostgreSQL; el `COMMIT` espera a la réplica síncrona.
4. El gateway calcula el hash SHA-256 y llama a `lb-interno-X:6000` → réplica C, que hace *upsert* en la colección `eventos_auditoria_p{hash mod 4}` con `w:majority`.
5. La respuesta incluye qué **gateway, réplica B, nodo PostgreSQL, réplica C y partición** atendieron, y cuántos reintentos fueron necesarios; la SPA lo muestra en el registro de peticiones.

---

## 2. Estrategia de Alta Disponibilidad y Escalabilidad

Tres pilares: **(1) redundancia activa** de todos los componentes de
procesamiento y persistencia, **(2) enrutamiento dinámico** con detección
temprana de fallos mediante balanceadores con health checks activos y
resiliencia en el cliente (timeouts, reintentos, circuit breaker), y **(3)
replicación con orquestación automática de liderazgo** en la capa de datos.

### 2.1 Eliminación de puntos únicos de falla

| Capa | Antes (Unidad 2) | Ahora (Unidad 3) | Tolera la caída de |
|---|---|---|---|
| Interfaz | Postman/cURL | 2 réplicas de la SPA | 1 frontend |
| Gateway | 1 contenedor | 2 réplicas tras HAProxy | 1 gateway |
| Balanceo interno | — | 2 HAProxy; el gateway rota entre ambos | 1 balanceador interno |
| Módulo B | 1 contenedor | 3 réplicas stateless | 2 réplicas |
| Módulo C | 1 contenedor | 3 réplicas stateless | 2 réplicas |
| PostgreSQL | 1 nodo | Primario + réplica síncrona (Patroni) | el primario (failover automático) |
| Consenso | — | etcd ×3 | 1 nodo etcd |
| MongoDB | 1 nodo | Replica Set de 3 nodos | 1 nodo (incluido el primario) |

**SPOF residual aceptado:** `lb-externo` es el único punto de entrada publicado
en el host. En producción se duplicaría con una IP virtual (keepalived/VRRP) o
un balanceador gestionado de la nube; en Docker Desktop no es posible compartir
una IP flotante entre contenedores, por lo que se documenta como limitación.
Es un proceso sin estado y con `restart: unless-stopped`, por lo que su
recuperación es de segundos.

**Stateless:** B y C no guardan nada en memoria ni en disco local; cualquier
réplica puede atender cualquier petición. El gateway sólo mantiene estado
operativo efímero (circuit breaker, cola de auditorías diferidas).

### 2.2 Balanceo de carga y enrutamiento

- **Tecnología:** HAProxy 2.9 en el balanceador externo y en los dos internos.
  En el primer avance se propuso NGINX para el balanceo interno; se cambió a
  HAProxy porque NGINX *open source* sólo ofrece health checks **pasivos**
  (detecta la falla cuando una petición real falla), mientras que el
  enunciado exige health checks **activos**. HAProxy además expone una página
  de estadísticas CSV que la consola usa para mostrar el estado de cada nodo.
- **Algoritmo:** Round Robin.
- **Justificación:** las operaciones de B y C son peticiones REST stateless,
  sin afinidad de sesión y con tiempos de servicio homogéneos; Round Robin
  reparte equitativamente y hace visible la distribución en el dashboard.
  (Least Connections se evaluó, pero con tiempos homogéneos el resultado es
  equivalente y Round Robin es más fácil de verificar.)
- **Health checks activos:** `GET /health` cada **2 s**, *timeout* **1 s**,
  `fall 2` (2 fallos consecutivos retiran el nodo) y `rise 2` (2 éxitos lo
  reincorporan). El `/health` de B y C verifica además la conectividad con su
  base de datos.
- **Reintentos en el balanceador:** `retries 2` + `option redispatch`: si la
  conexión a una réplica falla, HAProxy reenvía la petición a otra.
- **Resolución DNS dinámica:** `resolvers docker` (127.0.0.11) para seguir a
  un contenedor que reinicia con otra IP.

### 2.3 Resiliencia en el cliente (gateway)

| Mecanismo | Configuración | Objetivo |
|---|---|---|
| Timeout por intento | 6 s (`TIMEOUT_MS`) | No bloquear al usuario ante un servicio colgado. |
| Reintentos con backoff exponencial + jitter | 4 intentos: 250 ms, 500 ms, 1 s (+0–100 ms) | Absorber fallas transitorias y conmutaciones de BD. |
| Rotación entre balanceadores internos | `lb-interno-1` ↔ `lb-interno-2` | Sobrevivir a la caída de un balanceador interno. |
| Circuit Breaker por servicio | Abre tras 5 fallos consecutivos; 10 s abierto; luego SEMI_ABIERTO con 1 petición de prueba | Fallar rápido y no saturar un servicio caído. |
| Idempotencia | El gateway fija `id_transaccion` + `fecha_creacion`; B usa `ON CONFLICT DO NOTHING`; C usa *upsert* | Un reintento nunca duplica datos. |
| Auditoría diferida | Si C no está disponible, la transacción ya confirmada se responde y la auditoría se reintenta en segundo plano (hasta 10 veces, backoff hasta 30 s) | No perder la transacción por una falla de la auditoría. |

En el lado de los servicios: B reintenta la conexión a PostgreSQL 3 veces con
backoff (0.3 s, 0.6 s) y C reintenta la escritura en MongoDB hasta 4 veces con
backoff (200–1600 ms) dentro de un plazo de 5 s.

### 2.4 Mecanismos de failover automático y replicación

**PostgreSQL + Patroni + etcd**

- **Topología:** activo-pasivo, `pg-1`/`pg-2` con replicación en streaming.
  Se activa `synchronous_mode` de Patroni (**replicación semi-síncrona**): el
  `COMMIT` en el primario espera a que la réplica síncrona reciba el WAL ⇒
  **RPO = 0** para transacciones confirmadas. Con `synchronous_mode_strict:
  false`, si la réplica cae el primario sigue aceptando escrituras
  (se prioriza la disponibilidad).
- **Detección:** el líder renueva una llave en etcd cada `loop_wait` = 5 s; la
  llave tiene `ttl` = 20 s.
- **Conmutación:** si el primario muere o queda aislado, su llave expira, la
  réplica síncrona obtiene el liderazgo mediante consenso en etcd (quórum 2/3)
  y se promueve. Un primario aislado que no puede renovar la llave se degrada a
  sí mismo a sólo lectura ⇒ **sin split-brain**. Al volver, el antiguo primario
  se reincorpora como réplica usando `pg_rewind`.
- **Redirección de conexiones sin reiniciar servicios:** B usa una cadena
  libpq multi-host `host=pg-1,pg-2 … target_session_attrs=read-write`; libpq
  prueba los hosts y se queda con el que acepta escrituras, es decir, el
  primario vigente. Las lecturas del historial usan
  `target_session_attrs=prefer-standby` (lectura distribuida en la réplica).

**MongoDB Replica Set**

- **Topología:** `rs0` con 3 nodos (1 PRIMARY, 2 SECONDARY), `heartbeatIntervalMillis` 2 s, `electionTimeoutMillis` 5 s.
- **Conmutación:** ante la caída del PRIMARY, los dos nodos restantes conservan
  mayoría (2 de 3), eligen un nuevo PRIMARY (protocolo de elección basado en
  Raft) y el driver Go, que monitorea la topología cada 2 s, redirige las
  escrituras de C sin reiniciar el contenedor. Un PRIMARY aislado sin mayoría
  se degrada a SECONDARY.
- **Durabilidad:** escrituras con `w:majority` ⇒ una auditoría confirmada no se
  pierde en la conmutación. Lecturas del dashboard con `secondaryPreferred`.

### 2.5 Esquema de particionamiento

**PostgreSQL — particionamiento declarativo por rango de fechas**

```sql
CREATE TABLE transacciones (
  id_transaccion UUID, cuenta_origen VARCHAR(100), monto NUMERIC(14,2),
  tipo VARCHAR(50), estado VARCHAR(20), nodo_procesador VARCHAR(50),
  fecha_creacion TIMESTAMPTZ,
  PRIMARY KEY (id_transaccion, fecha_creacion)
) PARTITION BY RANGE (fecha_creacion);
-- transacciones_2026_11, transacciones_2026_12, … + transacciones_default
```

- Clave de partición: `fecha_creacion`, una partición por mes.
- Las réplicas de B crean al arrancar (con `pg_advisory_xact_lock` para no
  competir) el mes anterior, el actual y los 6 siguientes mediante la función
  `crear_particion_mensual()`, y repiten el mantenimiento cada 6 h. Si llega una
  fecha fuera de rango cae en `transacciones_default`.
- Beneficios: *partition pruning* en consultas por fecha (el historial reciente
  sólo escanea la partición del mes), índices más pequeños y archivado de meses
  antiguos con `DETACH PARTITION` sin bloquear las escrituras actuales.
- El dashboard muestra la cantidad de filas por partición.

**MongoDB — particionamiento lógico por hash del id de transacción**

- Clave de partición: `id_transaccion` con función hash **FNV-1a mod 4** ⇒
  colecciones `eventos_auditoria_p0 … p3` (equivalente a
  `{ id_transaccion: "hashed" }`). Cada colección tiene además un índice
  `hashed` y un índice único sobre `id_transaccion`.
- Justificación: los UUID se distribuyen uniformemente, evitando *hotspots*
  durante ráfagas; una consulta por id va directo a una sola partición.
- **Limitación y camino a sharding real:** un sharded cluster completo
  requiere config servers (Replica Set de 3), al menos 2 shards (cada uno un
  Replica Set de 3) y routers `mongos` (≈11 contenedores sólo para MongoDB),
  lo que excede los recursos de un equipo de desarrollo. El particionamiento
  lógico usa la misma clave y función de distribución, por lo que la migración
  sería: `sh.enableSharding("auditoria_db")` y
  `sh.shardCollection("auditoria_db.eventos_auditoria", { id_transaccion: "hashed" })`,
  dejando que el *balancer* de MongoDB redistribuya los *chunks*.

---

## 3. Interfaz gráfica — Nexo Bank Ops Center

Disponible en `http://localhost:8080` (servida por `frontend-1/2` a través de `lb-externo`).

| Vista | Requisito del enunciado | Contenido |
|---|---|---|
| **Dashboard** | Visualización de estado en tiempo real | KPIs (TPS del sistema, % de éxito, latencia p95/p99), nodos saludables, eventos recientes, gráfico de TPS, distribución de carga por réplica, historial de transacciones con el **nodo B** que la procesó, trazas de auditoría con **gateway / nodo B / nodo C / partición**, filas por partición en ambas BD. |
| **Operación** | Operación de transacciones | Formulario de transacción individual y **ráfagas controladas** (cantidad, concurrencia, pausa). Registro de cada petición con gateway, réplica B, nodo PostgreSQL, réplica C, partición y reintentos. |
| **Salud** | Health Dashboard | Estado de cada servidor en `lb-externo` y en ambos `lb-interno` (UP/DOWN, resultado del check, peticiones), miembros Patroni (rol, estado, timeline, lag), etcd, miembros del Replica Set, circuit breakers por gateway. |
| **Eventos** | Eventos de failover detectados | Línea de tiempo: nodos retirados/reincorporados, cambio de líder PostgreSQL, elección MongoDB, apertura/cierre de circuit breakers, gateway no disponible. |

La consola consulta `/api/estado` cada 2 s y detecta los eventos comparando
instantáneas consecutivas. Cuando el gateway no responde muestra el aviso
"Gateway no disponible" del prototipo.

---

## 4. Informe de Pruebas de Estrés y Caos

### 4.1 Configuración del entorno de pruebas

- **Herramientas:**
  - **k6 0.54** (contenedor `grafana/k6`, conectado a la red `nexo-frontend`) para carga y estrés.
  - **Scripts de control de Docker** (`docker kill/start/pause`, `docker network disconnect/connect`).
  - **tc netem** del kernel Linux vía `nicolaka/netshoot` compartiendo el namespace de red de la víctima, para latencia y pérdida de paquetes. Reemplaza a Toxiproxy (planificado en el 2º avance) porque no obliga a modificar la topología: la falla se inyecta en la interfaz real del contenedor.
  - **Métricas:** resumen de k6 (TPS, p95/p99, tasa de error), estadísticas de HAProxy, `docker stats` (CPU/RAM) y la consola Ops Center. Prometheus + Grafana, planificados en el 2º avance, no se incluyeron para no añadir más contenedores; las mismas métricas se obtienen de las fuentes anteriores.
- **Sondas de usuario:** durante los escenarios de caos un proceso envía una transacción cada 250 ms y registra código y latencia; con ellas se calcula la ventana de errores y el RTO visto por el usuario.
- **Perfiles de carga:**

| Escenario | Script | Perfil |
|---|---|---|
| 0 Línea base | `00-linea-base.sh` → `carga-base.js` | 20 tx/s constantes, 2 min |
| 1 Caída de contenedores | `01-caida-contenedores.sh` | 20 tx/s de fondo + sondas; 5 casos de `docker kill` |
| 2 Fallos de red | `02-fallos-red.sh` | 20 tx/s de fondo + sondas; 5 casos |
| 3 Sobrecarga | `03-sobrecarga.sh` → `sobrecarga.js` | rampa 10→50→150 tx/s, 2 min sostenido, pico 225 tx/s (5,5 min) |
| 4 Estrés de usuarios | `04-estres-usuarios.sh` → `estres-usuarios.js` | `progresivo`: 25→50→100→150→200→300→400 VUs (1 min c/u). `entregable2`: rampa 2 min a 200 VUs, 3 min estable, picos de 30 s a 300 VUs cada 2 min (10 min) |

- **Equipo de pruebas:** _(completar: CPU, RAM, SO, versión de Docker Desktop y recursos asignados)_.

### 4.2 Resultados comparativos y métricas clave

> Los valores se obtienen ejecutando `bash pruebas/ejecutar-todo.sh`; cada
> script deja un informe `.md` con sus tablas en `pruebas/resultados/`.
> Copiar aquí las cifras obtenidas en el equipo de la defensa.

| Escenario ejecutado | Falla inyectada | TPS promedio (tx/s) | Latencia p95 (ms) | Latencia p99 (ms) | Tasa de error (%) | Detección (s) | RTO (s) |
|---|---|---|---|---|---|---|---|
| 0 Línea base | Ninguna | | | | | N/A | N/A |
| 1a Réplica Módulo B | `docker kill modulo-b-1` | | | | | | |
| 1b Réplica Módulo C | `docker kill modulo-c-1` | | | | | | |
| 1c Réplica Gateway | `docker kill gateway-1` | | | | | | |
| 1d Primario PostgreSQL | `docker kill <líder Patroni>` | | | | | | |
| 1e Primario MongoDB | `docker kill <PRIMARY rs0>` | | | | | | |
| 2a Latencia | netem +300 ms en `modulo-b-1` | | | | | N/A | N/A |
| 2b Pérdida de paquetes | netem 30 % en `modulo-b-2` | | | | | N/A | N/A |
| 2c Servicio colgado | `docker pause` de C ×3 | | | | | (CB) | |
| 2d Partición PostgreSQL | `network disconnect` del líder | | | | | | |
| 2e Partición MongoDB | `network disconnect` del PRIMARY | | | | | | |
| 3 Sobrecarga | hasta 225 tx/s | | | | | N/A | N/A |
| 4 Estrés usuarios | hasta 400 VUs | | | | | N/A | N/A |

**RPO / integridad**

| Escenario | Confirmadas (HTTP 200) | Filas PostgreSQL | Auditorías MongoDB | Transacciones confirmadas perdidas |
|---|---|---|---|---|
| 1 Caída de contenedores | | | | |
| 2 Fallos de red | | | | |
| 3 Sobrecarga | | | | |

**Punto de quiebre y recursos (escenario 4)**

| Etapa (VUs) | Tasa de error | p95 (ms) |
|---|---|---|
| 25 | | |
| 50 | | |
| 100 | | |
| 150 | | |
| 200 | | |
| 300 | | |
| 400 | | |

| Contenedor | CPU máx. % | RAM máx. | Peticiones atendidas |
|---|---|---|---|
| gateway-1 / gateway-2 | | | |
| modulo-b-1 / 2 / 3 | | | |
| modulo-c-1 / 2 / 3 | | | |
| pg-1 / pg-2 | | | |
| mongo-1 / 2 / 3 | | | |

### 4.3 Evidencias y capturas de métricas

Incluir para cada escenario:

1. Captura del resumen de k6 (umbrales, `tx_latencia` p95/p99, `tx_5xx`, `reparto_*`).
2. Captura de la vista **Salud** durante la falla (nodo en rojo / nuevo líder).
3. Captura de la vista **Eventos** con la secuencia caída → failover → reincorporación.
4. Captura de la página de estadísticas de HAProxy (`http://localhost:8404/stats`).
5. Tabla del informe generado en `pruebas/resultados/`.

### 4.4 Comportamiento esperado y análisis

El análisis final debe contrastar estas hipótesis (derivadas de la
configuración) con lo medido:

- **Réplica de B, C o gateway (1a–1c).** Las peticiones en curso hacia el nodo
  muerto fallan a nivel de conexión; HAProxy las reenvía a otra réplica
  (`redispatch`) y el gateway reintenta, por lo que se espera **0 % o muy pocos
  errores visibles**. HAProxy retira el nodo tras 2 checks fallidos ⇒
  **detección ≈ 2–4 s**. Las 2 réplicas restantes absorben la carga. Al
  hacer `docker start` el nodo vuelve al pool tras 2 checks exitosos.
- **Primario PostgreSQL (1d).** Con `docker kill` el primario no libera la
  llave de liderazgo: Patroni debe esperar el `ttl` (20 s) ⇒ **detección
  ≈ 20–25 s**. Las escrituras de ese intervalo agotan los reintentos (≈ 2 s) y
  devuelven 503 ⇒ ventana de errores ≈ RTO. **RPO = 0** gracias a la
  replicación síncrona. Con `docker stop` (apagado ordenado) Patroni libera la
  llave y la conmutación debería ser de pocos segundos. Las lecturas del
  historial siguen funcionando desde la réplica durante la conmutación.
- **Primario MongoDB (1e).** Elección tras `electionTimeoutMillis` (5 s) ⇒
  **RTO ≈ 6–12 s**. Mientras no hay PRIMARY, C reintenta dentro de su plazo de
  5 s; si se agota, el gateway responde la transacción como confirmada con
  auditoría **PENDIENTE** y la reenvía al recuperarse, por lo que la tasa de
  error de transacciones debería ser cercana a 0.
- **Latencia (2a).** Un tercio de las peticiones B tarda +300 ms ⇒ sube p95
  pero no la tasa de error (el timeout es 6 s). Muestra el límite de Round
  Robin frente a nodos lentos (Least Connections lo mitigaría).
- **Pérdida de paquetes (2b).** TCP retransmite; los health checks pueden
  fallar intermitentemente y retirar la réplica ("flapping"). Los reintentos del
  gateway deben mantener la tasa de error baja.
- **Servicio colgado (2c).** Health checks con timeout 1 s ⇒ las 3 réplicas C
  salen del pool; HAProxy responde 503; el gateway reintenta con backoff y el
  **circuit breaker se abre** tras 5 fallos, devolviendo error inmediato a C
  (las transacciones siguen confirmándose y la auditoría queda diferida). Al
  reanudar, el CB pasa a SEMI_ABIERTO → CERRADO y se vacía la cola.
- **Particiones (2d, 2e).** El nodo aislado pierde contacto con etcd / con la
  mayoría y **se degrada solo**; la contraparte elige nuevo líder. El script
  verifica explícitamente que el nodo aislado ya no sea primario (ausencia de
  *split-brain*).
- **Sobrecarga (3).** Cuellos de botella esperados: CPU del contenedor
  FastAPI (un solo worker por réplica), apertura de una conexión PostgreSQL por
  petición y la espera del commit síncrono. Se verifica que
  `confirmadas ≤ filas en PostgreSQL` (sin pérdida).
- **Estrés (4).** El punto de quiebre se define como la primera etapa con
  error > 5 % o p95 > 2 s. Se espera que los gateways y B escalen de forma
  pareja (Round Robin) y que PostgreSQL primario sea el recurso más cargado.

### 4.5 Cuellos de botella y plan de mejora

| Hallazgo (2º avance / esperado) | Acción aplicada en la entrega final | Mejora futura |
|---|---|---|
| Saturación de `max_connections` cuando todas las instancias reconectan tras el failover | `max_connections = 200`; 3 réplicas B × 40 hilos = 120 conexiones máx.; backoff con jitter en B y en el gateway para escalonar reconexiones | PgBouncer en modo *transaction* por réplica de B |
| Tiempo de detección de Patroni | `ttl` 20 s / `loop_wait` 5 s (mínimos seguros de Patroni) | Watchdog de Patroni para reducir el riesgo de dos primarios |
| Reintentos sin idempotencia podían duplicar | UUID y fecha generados en el gateway + `ON CONFLICT` / upsert | — |
| Falla de C dejaba transacciones sin auditoría | Auditoría diferida en el gateway | Patrón *Outbox* en PostgreSQL o cola de mensajes (Kafka/RabbitMQ) |
| Red Docker única (`isolated-network`) | Cuatro redes segmentadas, tres de ellas `internal` | Políticas mTLS entre servicios |
| Balanceador externo único | Proceso stateless con reinicio automático | keepalived/VRRP con IP virtual |

---

## 5. Cobertura de los requisitos del enunciado

| Requisito (Proyecto Unidad 3) | Implementación | Ubicación |
|---|---|---|
| 3.1 SPA: transacciones individuales y ráfagas | Vista Operación | `frontend/` |
| 3.1 Historial, auditoría y nodo que atendió | Vista Dashboard + registro de peticiones | `frontend/app.js`, respuesta `nodos` del gateway |
| 3.1 Health Dashboard y eventos de failover | Vistas Salud y Eventos, `/api/estado` | `frontend/`, `modulo-a/index.js` |
| 3.2 B y C con ≥ 2–3 réplicas stateless | 3 + 3 réplicas | `docker-compose.yml` |
| 3.2 BD1 Primario-Réplica (asíncrona/semi-síncrona) | Patroni `synchronous_mode` | `infra/patroni/` |
| 3.2 BD2 Replica Set de 3 nodos con elección | `rs0` mongo-1/2/3 | `infra/mongo/`, compose |
| 3.2 Replicación en contenedores distintos | Un contenedor y un volumen por nodo | compose |
| 3.3 Reverse proxy con Round Robin y health checks activos | HAProxy externo + 2 internos | `infra/haproxy/` |
| 3.3 Failover de BD sin reiniciar aplicaciones | Patroni + libpq multi-host; driver Mongo | `modulo-b/main.py`, `modulo-c/main.go` |
| 3.4 Particionamiento BD1 | RANGE mensual por `fecha_creacion` | `modulo-b/main.py` |
| 3.4 Particionamiento BD2 | Hash FNV-1a(id) mod 4 + índice hashed | `modulo-c/main.go` |
| 4.1 Caída abrupta (app y primarios BD) con tráfico | `01-caida-contenedores.sh` | `pruebas/caos/` |
| 4.2 Latencia, pérdida, partición; timeouts, retries, backoff, CB | `02-fallos-red.sh` + gateway | `pruebas/caos/`, `modulo-a/` |
| 4.3 Sobrecarga: TPS, 5xx, integridad | `03-sobrecarga.sh` + `sobrecarga.js` | `pruebas/` |
| 4.4 Estrés: punto de quiebre, CPU/RAM, distribución | `04-estres-usuarios.sh` + `estres-usuarios.js` | `pruebas/` |
| 5.2 Backend con `/health`, reintentos, conexión a clústeres | A, B y C | `modulo-*/` |
| 5.2 Archivo único de orquestación con volúmenes por nodo | `docker-compose.yml` | raíz |
| 5.2 Scripts de carga y de inyección de fallos | k6 `.js` + bash | `pruebas/` |
