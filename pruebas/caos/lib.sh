#!/usr/bin/env bash
# Funciones comunes de los scripts de pruebas (bash: Linux, macOS o Git Bash en Windows).
set -uo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
API="${API:-http://localhost:8080}"
RESULTADOS="$RAIZ/pruebas/resultados"
K6_IMAGEN="${K6_IMAGEN:-grafana/k6:0.54.0}"
RED_K6="${RED_K6:-nexo-frontend}"
mkdir -p "$RESULTADOS"
export MSYS_NO_PATHCONV=1   # evita que Git Bash reescriba rutas de contenedor

FECHA="$(date +%Y%m%d-%H%M%S)"

now_ms() {
  local t
  t="$(date +%s%3N 2>/dev/null)"
  if [[ "$t" =~ ^[0-9]+$ ]]; then echo "$t"; else perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; fi
}

seg() { awk -v ms="$1" 'BEGIN { if (ms < 0) print "N/A"; else printf "%.2f", ms/1000 }'; }

log() { echo "[$(date +%H:%M:%S)] $*"; }

ruta_docker() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }

resumen() { curl -s -m 4 "$API/api/estado/resumen" 2>/dev/null; }

# valor <clave>  -> lee una línea clave=valor del resumen del gateway
valor() { resumen | grep "^$1=" | head -1 | cut -d= -f2-; }

# estado_srv <lb> <backend> <servidor> -> UP / DOWN / MAINT ...
estado_srv() { resumen | grep "^srv\.$1\.$2\.$3=" | head -1 | cut -d= -f2 | cut -d'|' -f1; }

# esperar <timeout_s> <función/condición...>: devuelve ms transcurridos o -1
esperar() {
  local limite=$1; shift
  local t0; t0=$(now_ms)
  while true; do
    if "$@"; then echo $(( $(now_ms) - t0 )); return 0; fi
    if (( $(now_ms) - t0 > limite * 1000 )); then echo -1; return 1; fi
    sleep 0.5
  done
}

# Sonda de usuario: POST de transacción cada ~250 ms -> archivo "t_ms codigo latencia_ms"
iniciar_sondas() {
  local archivo=$1
  : > "$archivo"
  (
    while true; do
      local t; t=$(now_ms)
      local salida
      salida=$(curl -s -o /dev/null -w '%{http_code} %{time_total}' -m 10 -X POST \
        -H 'Content-Type: application/json' \
        -d "{\"cuenta_origen\":\"SONDA-$FECHA\",\"monto\":1,\"tipo\":\"SONDA\"}" \
        "$API/api/transacciones" 2>/dev/null || echo "000 0")
      local codigo=${salida%% *}
      local lat; lat=$(awk -v s="${salida##* }" 'BEGIN{printf "%d", s*1000}')
      echo "$t $codigo $lat" >> "$archivo"
      sleep 0.25
    done
  ) &
  SONDAS_PID=$!
}

detener_sondas() { kill "$SONDAS_PID" 2>/dev/null; wait "$SONDAS_PID" 2>/dev/null; }

# analizar_sondas <archivo> <t0_ms>
#   imprime: total fallidas rto_ms p95_ms max_ms
#   rto_ms = desde la inyección hasta la primera sonda exitosa posterior a la última falla
analizar_sondas() {
  local base
  base=$(awk -v t0="$2" '
    $1 >= t0 { total++; t[total]=$1; c[total]=$2; if ($2 != "200") { fallidas++; ultima=$1 } }
    END {
      rto = 0
      if (fallidas > 0) {
        rto = -1
        for (i=1;i<=total;i++) if (t[i] > ultima && c[i]=="200") { rto = t[i]-t0; break }
      }
      printf "%d %d %d", total, fallidas+0, rto
    }' "$1")
  local lats; lats=$(awk -v t0="$2" '$1 >= t0 { print $3 }' "$1" | sort -n)
  local n; n=$(printf '%s\n' "$lats" | grep -c .)
  local p95=0 max=0
  if (( n > 0 )); then
    local idx=$(( (n * 95 + 99) / 100 ))
    p95=$(printf '%s\n' "$lats" | sed -n "${idx}p")
    max=$(printf '%s\n' "$lats" | tail -1)
  fi
  echo "$base $p95 $max"
}

# Ejecuta un script k6 dentro de un contenedor conectado a la red frontend.
# Uso: k6_run <script.js> [VAR=valor ...]
k6_run() {
  local script=$1; shift
  local envs=()
  for kv in "$@"; do envs+=(-e "$kv"); done
  docker run --rm -i ${K6_NOMBRE:+--name "$K6_NOMBRE"} --network "$RED_K6" \
    -v "$(ruta_docker "$RAIZ/pruebas/k6"):/scripts:ro" \
    -v "$(ruta_docker "$RESULTADOS"):/resultados" \
    -e BASE_URL=http://lb-externo:8080 "${envs[@]}" \
    "$K6_IMAGEN" run "/scripts/$script"
}

# metrica_k6 <archivo.txt> <clave>  (ej. tx_latencia.p(95))
metrica_k6() { grep -F "$2=" "$1" | head -1 | cut -d= -f2; }

# Tráfico k6 de fondo (carga-base) mientras se inyectan fallas.
iniciar_carga_fondo() {
  local nombre=$1 rate=${2:-20}
  FONDO_RUN_ID="$(echo "$nombre" | tr -dc 'A-Za-z0-9' | tr 'a-z' 'A-Z')$FECHA"
  FONDO_NOMBRE="$nombre"
  docker rm -f k6-fondo >/dev/null 2>&1
  K6_NOMBRE=k6-fondo k6_run carga-base.js RATE="$rate" DURACION=60m NOMBRE="$nombre" RUN_ID="$FONDO_RUN_ID" \
    > "$RESULTADOS/$nombre-$FECHA-k6.log" 2>&1 &
  FONDO_PID=$!
  log "Carga de fondo k6 iniciada ($rate tx/s, RUN_ID=$FONDO_RUN_ID)"
  sleep 15
}

# Detiene la carga de fondo (k6 genera igualmente su resumen) y verifica integridad.
detener_carga_fondo() {
  local informe=$1
  docker stop -t 60 k6-fondo >/dev/null 2>&1
  wait "$FONDO_PID" 2>/dev/null
  sleep 10
  local txt="$RESULTADOS/$FONDO_NOMBRE-$FONDO_RUN_ID.txt"
  local ok="" p95="" p99="" err=""
  if [[ -f "$txt" ]]; then
    ok=$(metrica_k6 "$txt" "tx_ok.count"); p95=$(metrica_k6 "$txt" "tx_latencia.p(95)")
    p99=$(metrica_k6 "$txt" "tx_latencia.p(99)"); err=$(metrica_k6 "$txt" "tx_5xx.rate")
  fi
  local integ; integ=$(curl -s -m 15 "$API/api/integridad?prefijo=$FONDO_RUN_ID")
  local pg mg
  pg=$(echo "$integ" | grep -o '"filas":[0-9]*' | head -1 | cut -d: -f2)
  mg=$(echo "$integ" | grep -o '"documentos":[0-9]*' | head -1 | cut -d: -f2)
  {
    echo
    echo "### Tráfico de fondo k6 e integridad (RUN_ID \`$FONDO_RUN_ID\`)"
    echo
    echo "| Confirmadas por k6 (HTTP 200) | Filas en PostgreSQL | Docs. auditoría MongoDB | Tasa 5xx | p95 (ms) | p99 (ms) | Pérdida de confirmadas |"
    echo "|---|---|---|---|---|---|---|"
    local perdida="N/A"
    [[ -n "$ok" && -n "$pg" ]] && perdida=$(( ok > pg ? ok - pg : 0 ))
    echo "| ${ok:-?} | ${pg:-?} | ${mg:-?} | ${err:-?} | ${p95:-?} | ${p99:-?} | $perdida |"
  } >> "$informe"
}

verificar_entorno() {
  command -v docker >/dev/null || { echo "ERROR: docker no está en el PATH"; exit 1; }
  command -v curl >/dev/null || { echo "ERROR: curl no está instalado"; exit 1; }
  if ! resumen | grep -q '^gateway='; then
    echo "ERROR: el sistema no responde en $API. Ejecute primero: docker compose up --build -d"
    exit 1
  fi
}
