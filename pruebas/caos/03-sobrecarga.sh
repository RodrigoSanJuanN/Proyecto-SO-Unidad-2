#!/usr/bin/env bash
# =============================================================================
# Escenario 3 - Sobrecarga de transacciones
#
# k6 (ramping-arrival-rate) envía escrituras concurrentes crecientes hasta
# MAX_RATE*1.5 tx/s para saturar los pools de conexión y la replicación
# (PostgreSQL semi-síncrono y MongoDB w:majority). Luego se espera a que la
# carga se estabilice y se verifica la INTEGRIDAD:
#   - Confirmadas por k6 (HTTP 200)  vs  filas en PostgreSQL  vs  auditorías.
#   - Lag de replicación reportado por Patroni.
#
# Uso: bash pruebas/caos/03-sobrecarga.sh [MAX_RATE]
# =============================================================================
source "$(dirname "$0")/lib.sh"
MAX_RATE="${1:-150}"
verificar_entorno

RUN_ID="SOBRE$FECHA"
INFORME="$RESULTADOS/03-sobrecarga-$FECHA.md"
ANTES_PG=$(valor pg_total)

log "Sobrecarga: hasta $MAX_RATE tx/s (pico $(( MAX_RATE * 3 / 2 )) tx/s), RUN_ID=$RUN_ID"
k6_run sobrecarga.js MAX_RATE="$MAX_RATE" RUN_ID="$RUN_ID" | tee "$RESULTADOS/sobrecarga-$FECHA-k6.log"

log "Esperando estabilización (replicación y auditorías diferidas)..."
sleep 30
TXT="$RESULTADOS/sobrecarga-$RUN_ID.txt"
INTEG=$(curl -s -m 30 "$API/api/integridad?prefijo=$RUN_ID")
PG=$(echo "$INTEG" | grep -o '"filas":[0-9]*' | head -1 | cut -d: -f2)
PGU=$(echo "$INTEG" | grep -o '"ids_unicos":[0-9]*' | head -1 | cut -d: -f2)
MG=$(echo "$INTEG" | grep -o '"documentos":[0-9]*' | head -1 | cut -d: -f2)
OK=$(metrica_k6 "$TXT" 'tx_ok.count')
ERR=$(metrica_k6 "$TXT" 'tx_error.count')
PERDIDA="N/A"; [[ -n "$OK" && -n "$PG" ]] && PERDIDA=$(( OK > PG ? OK - PG : 0 ))
EXTRA="N/A";  [[ -n "$OK" && -n "$PG" ]] && EXTRA=$(( PG > OK ? PG - OK : 0 ))

{
  echo "# Escenario 3 - Sobrecarga de transacciones ($FECHA)"
  echo
  echo "## Rendimiento"
  echo
  echo "| Métrica | Valor |"
  echo "|---|---|"
  echo "| Tasa objetivo máxima | $MAX_RATE tx/s (pico $(( MAX_RATE * 3 / 2 )) tx/s) |"
  echo "| Transacciones confirmadas (200) | ${OK:-?} |"
  echo "| Transacciones fallidas | ${ERR:-0} |"
  echo "| TPS promedio logrado | $(metrica_k6 "$TXT" 'tx_ok.rate') |"
  echo "| Tasa de error 5xx | $(metrica_k6 "$TXT" 'tx_5xx.rate') |"
  echo "| Latencia promedio (ms) | $(metrica_k6 "$TXT" 'tx_latencia.avg') |"
  echo "| Latencia p95 (ms) | $(metrica_k6 "$TXT" 'tx_latencia.p(95)') |"
  echo "| Latencia p99 (ms) | $(metrica_k6 "$TXT" 'tx_latencia.p(99)') |"
  echo "| Latencia máxima (ms) | $(metrica_k6 "$TXT" 'tx_latencia.max') |"
  echo "| Reintentos internos del gateway | $(metrica_k6 "$TXT" 'tx_reintentos_internos.count') |"
  echo "| VUs máximos usados | $(metrica_k6 "$TXT" 'vus_max.max') |"
  echo
  echo "## Integridad tras estabilizar"
  echo
  echo "| Confirmadas k6 | Filas PostgreSQL | IDs únicos PG | Auditorías MongoDB | Pérdida de confirmadas | Filas sin confirmación al cliente* |"
  echo "|---|---|---|---|---|---|"
  echo "| ${OK:-?} | ${PG:-?} | ${PGU:-?} | ${MG:-?} | $PERDIDA | $EXTRA |"
  echo
  echo "\\* Transacciones que se comprometieron en la BD pero cuyo cliente recibió timeout/error (no son pérdida: el reintento con el mismo id sería idempotente)."
  echo
  echo "## Estado de replicación al terminar"
  echo
  echo '```'
  resumen | grep -E '^(pg\.|pg_lider|mongo\.|mongo_primario|auditorias_pendientes|pg_total|mongo_total)'
  echo '```'
  echo
  echo "Filas totales en PostgreSQL antes: ${ANTES_PG:-?} / después: $(valor pg_total)"
  echo
  echo "## Distribución de carga entre réplicas (k6)"
  echo
  echo '```'
  grep -E '^reparto_' "$TXT" | grep '\.count='
  echo '```'
} > "$INFORME"
log "Informe generado: $INFORME"
cat "$INFORME"
