# Proyecto SO — Unidad 3: Nexo Bank

## Alta disponibilidad, tolerancia a fallos y escalabilidad

Evolución del sistema distribuido políglota de la Unidad 2 (Node.js + Python +
Go, PostgreSQL + MongoDB) hacia una topología **sin puntos únicos de falla**,
con balanceo de carga, *failover* automático de bases de datos,
particionamiento de datos, una consola web de operación y monitoreo, y una
batería reproducible de pruebas de caos y estrés.

- Documento de arquitectura y resiliencia (entregable 5.1): [`docs/Arquitectura_y_Resiliencia.md`](docs/Arquitectura_y_Resiliencia.md)
- Consola web: `http://localhost:8080`
- Estadísticas de HAProxy: `http://localhost:8404/stats`

## Topología

```text
                         Cliente / Operador
                                │  :8080
 ┌──────────────── red frontend (nexo-frontend) ────────────────┐
 │  lb-externo (HAProxy, Round Robin + /health)                   │
 │     ├── "/"      → frontend-1, frontend-2 (NGINX, SPA)         │
 │     └── "/api/*" → gateway-1, gateway-2                        │
 └────────────────────────────────────────────────────────────────┘
 ┌──────────────── red gateway (nexo-gateway, internal) ──────────┐
 │  gateway-1, gateway-2 (Node.js) ── reintentos + circuit breaker│
 │        └──→ lb-interno-1, lb-interno-2 (HAProxy)               │
 └────────────────────────────────────────────────────────────────┘
 ┌──────────────── red aplicación (nexo-aplicacion, internal) ────┐
 │  :5000 → modulo-b-1/2/3 (FastAPI)   :6000 → modulo-c-1/2/3 (Go) │
 └────────────────────────────────────────────────────────────────┘
 ┌──────────────── red datos (nexo-datos, internal) ──────────────┐
 │  pg-1 ⇄ pg-2 (PostgreSQL 15 + Patroni, réplica síncrona)        │
 │  etcd-1, etcd-2, etcd-3 (consenso de Patroni)                   │
 │  mongo-1, mongo-2, mongo-3 (Replica Set rs0)                    │
 └────────────────────────────────────────────────────────────────┘
```

| Componente | Tecnología | Instancias | Función |
|---|---|---|---|
| Frontend | HTML/CSS/JS vanilla + NGINX | 2 | Nexo Bank Ops Center: operación y monitoreo |
| Balanceador externo | HAProxy 2.9 | 1 | Entrada única, Round Robin, health checks activos |
| Módulo A (gateway) | Node.js + Express | 2 | Validación, orquestación B→C, reintentos, circuit breaker |
| Balanceador interno | HAProxy 2.9 | 2 | Pools de B y C con health checks activos |
| Módulo B | Python + FastAPI | 3 | Transacciones en PostgreSQL (stateless) |
| Módulo C | Go | 3 | Auditoría en MongoDB (stateless) |
| PostgreSQL | PostgreSQL 15 + Patroni 3.3 + etcd 3.5 | 2 + 3 | Primario/réplica con failover automático |
| MongoDB | MongoDB 7 | 3 | Replica Set con elección automática |

## Requisitos

- Docker Desktop (o Docker Engine) con Docker Compose v2.
- Recomendado: 4 CPU y **6 GB de RAM** asignados a Docker (la topología tiene 22 contenedores).
- Puertos 8080 y 8404 libres.
- Internet en la primera construcción (imágenes y dependencias).
- Para las pruebas: `bash` y `curl` (Linux/macOS, o **Git Bash** en Windows). k6 se ejecuta en un contenedor, no hay que instalarlo.

## Ejecución

```bash
docker compose up --build -d
docker compose ps
```

El primer arranque tarda 1–2 minutos: etcd forma quórum, Patroni inicializa el
clúster PostgreSQL y clona la réplica, `mongo-init` inicializa el Replica Set y
después arrancan los servicios. Cuando `docker compose ps` muestra los módulos
como `healthy`, abrir `http://localhost:8080`.

```bash
docker compose down        # detener (conserva datos)
docker compose down -v     # detener y borrar los volúmenes de todos los nodos
```

> Si existía el despliegue de la Unidad 2, los contenedores antiguos
> (`modulo-a`, `db-relacional`, …) quedan huérfanos: usar
> `docker compose up --build -d --remove-orphans`.

## Consola web (Nexo Bank Ops Center)

| Vista | Qué permite |
|---|---|
| Dashboard | TPS, % de éxito, latencia p95/p99, nodos saludables, distribución de carga por réplica, historial de transacciones y auditoría con el nodo que atendió cada una, filas por partición. |
| Operación | Transacción individual y ráfagas controladas (cantidad, concurrencia, pausa); registro de qué gateway / B / PostgreSQL / C / partición atendió cada petición. |
| Salud | Estado de cada nodo en los tres HAProxy, miembros Patroni (rol, lag, timeline), etcd, Replica Set y circuit breakers. |
| Eventos | Línea de tiempo de caídas, reincorporaciones, failover de PostgreSQL, elecciones de MongoDB y circuit breakers. |

## API (a través de `http://localhost:8080`)

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/api/transacciones` | Crea una transacción `{cuenta_origen, monto, tipo}`. La respuesta incluye `nodos` y `reintentos`. |
| GET | `/api/transacciones?limit=50` | Historial (lectura desde la réplica PostgreSQL). |
| GET | `/api/auditoria?limit=50` | Trazas de auditoría (lectura `secondaryPreferred`). |
| GET | `/api/estado` | Estado completo del clúster (HAProxy, Patroni, etcd, Replica Set, circuit breakers, estadísticas). |
| GET | `/api/estado/resumen` | El mismo estado en texto `clave=valor` (lo usan los scripts). |
| GET | `/api/stats` | Totales y filas por partición en ambas BD. |
| GET | `/api/integridad?prefijo=X` | Cuenta transacciones y auditorías cuya cuenta empieza con `X`. |
| GET | `/health`, `/api/health` | Salud del gateway. B y C exponen `/health` internamente. |

Ejemplo desde PowerShell:

```powershell
Invoke-RestMethod -Uri "http://localhost:8080/api/transacciones" -Method Post -ContentType "application/json" -Body '{"cuenta_origen":"123456789","monto":1500.50,"tipo":"TRANSFERENCIA"}'
```

La colección Postman `pruebas.json` de la Unidad 2 sigue funcionando contra la misma URL.

## Alta disponibilidad (resumen)

- **Balanceo:** HAProxy Round Robin; `GET /health` cada 2 s, timeout 1 s, 2 fallos retiran el nodo y 2 éxitos lo reincorporan; `redispatch` reenvía peticiones de un nodo caído.
- **Gateway:** timeout 6 s, 4 intentos con backoff exponencial (250/500/1000 ms + jitter) rotando entre `lb-interno-1/2`, circuit breaker (5 fallos → abierto 10 s), idempotencia por `id_transaccion`, auditoría diferida si C no responde.
- **PostgreSQL:** Patroni + etcd; replicación síncrona (RPO 0); si cae el primario la réplica se promueve automáticamente; B usa libpq multi-host `target_session_attrs=read-write`, por lo que sigue al nuevo primario sin reiniciar.
- **MongoDB:** Replica Set de 3 nodos, `w:majority`; el driver de Go sigue al nuevo PRIMARY.
- **Particionamiento:** PostgreSQL `PARTITION BY RANGE (fecha_creacion)` mensual; MongoDB hash FNV-1a(`id_transaccion`) mod 4 en `eventos_auditoria_p0..p3`.

Detalle y justificación en el [documento de arquitectura](docs/Arquitectura_y_Resiliencia.md).

## Pruebas de resiliencia, caos y estrés

Con el sistema levantado, desde la raíz del proyecto (en Windows, abrir **Git Bash**):

```bash
bash pruebas/caos/00-linea-base.sh            # línea base 20 tx/s, 2 min
bash pruebas/caos/01-caida-contenedores.sh    # docker kill de réplicas y primarios de BD con tráfico
bash pruebas/caos/02-fallos-red.sh            # latencia, pérdida, servicio colgado, particiones
bash pruebas/caos/03-sobrecarga.sh 150        # escrituras hasta 225 tx/s + verificación de integridad
bash pruebas/caos/04-estres-usuarios.sh       # 25 → 400 usuarios, CPU/RAM, punto de quiebre
bash pruebas/ejecutar-todo.sh                 # todo lo anterior (~40 min)
```

Cada script genera un informe Markdown con sus tablas en `pruebas/resultados/`
(además del resumen JSON de k6). Opciones útiles:

- `01-caida-contenedores.sh --solo app|bd` y `02-fallos-red.sh --solo latencia|perdida|circuito|particion` para repetir un caso en la defensa.
- `--sin-carga` para no lanzar el tráfico k6 de fondo.
- `04-estres-usuarios.sh entregable2` reproduce el perfil del 2º avance (200 VUs, 10 min, picos).
- Variable `API` si el sistema no está en `http://localhost:8080`.

Inyección manual de fallas para la demostración:

```bash
docker kill modulo-b-1                         # caída de una réplica
docker kill $(curl -s localhost:8080/api/estado/resumen | grep ^pg_lider= | cut -d= -f2)   # primario PostgreSQL
docker pause modulo-c-1 modulo-c-2 modulo-c-3  # abre el circuit breaker
docker unpause modulo-c-1 modulo-c-2 modulo-c-3
docker start modulo-b-1
```

## Estructura del repositorio

```text
.
├── docker-compose.yml          # Topología completa (22 contenedores, 4 redes, 8 volúmenes)
├── docs/
│   └── Arquitectura_y_Resiliencia.md
├── frontend/                   # SPA Nexo Bank Ops Center
├── infra/
│   ├── haproxy/                # lb-externo.cfg, lb-interno.cfg
│   ├── patroni/                # Imagen PostgreSQL + Patroni, patroni.yml, post-bootstrap.sh
│   └── mongo/                  # init-replica.js (Replica Set rs0)
├── modulo-a/                   # Gateway Node.js
├── modulo-b/                   # Servicio transaccional Python
├── modulo-c/                   # Servicio de auditoría Go
├── pruebas/
│   ├── k6/                     # carga-base.js, sobrecarga.js, estres-usuarios.js, lib.js
│   ├── caos/                   # 00..04 *.sh y lib.sh
│   ├── ejecutar-todo.sh
│   └── resultados/             # informes generados
└── pruebas.json                # Colección Postman (Unidad 2)
```

## Credenciales

Las contraseñas de `docker-compose.yml` son sólo de demostración. En un
entorno real se gestionarían con *Docker secrets* o un gestor de secretos.
