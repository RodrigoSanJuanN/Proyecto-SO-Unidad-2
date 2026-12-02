#!/usr/bin/env bash
# =============================================================================
# Escenario 0 - Línea base (sin fallas). Sirve de referencia para comparar
# TPS, latencia p95/p99 y tasa de error del resto de escenarios.
# Uso: bash pruebas/caos/00-linea-base.sh [RATE] [DURACION]
# =============================================================================
source "$(dirname "$0")/lib.sh"
RATE="${1:-20}"
DURACION="${2:-2m}"
verificar_entorno

RUN_ID="BASE$FECHA"
INFORME="$RESULTADOS/00-linea-base-$FECHA.md"
log "Línea base: $RATE tx/s durante $DURACION (RUN_ID=$RUN_ID)"
k6_run carga-base.js RATE="$RATE" DURACION="$DURACION" NOMBRE=linea-base RUN_ID="$RUN_ID" | tee "$RESULTADOS/linea-base-$FECHA-k6.log"

TXT="$RESULTADOS/linea-base-$RUN_ID.txt"
sleep 5
INTEG=$(curl -s -m 15 "$API/api/integridad?prefijo=$RUN_ID")
PG=$(echo "$INTEG" | grep -o '"filas":[0-9]*' | head -1 | cut -d: -f2)
MG=$(echo "$INTEG" | grep -o '"documentos":[0-9]*' | head -1 | cut -d: -f2)
{
  echo "# Escenario 0 - Línea base ($FECHA)"
  echo
  echo "| Tasa objetivo | TPS logrado | p95 (ms) | p99 (ms) | Tasa error HTTP | Confirmadas | Filas PG | Docs Mongo |"
  echo "|---|---|---|---|---|---|---|---|"
  echo "| $RATE tx/s | $(metrica_k6 "$TXT" 'tx_ok.rate') | $(metrica_k6 "$TXT" 'tx_latencia.p(95)') | $(metrica_k6 "$TXT" 'tx_latencia.p(99)') | $(metrica_k6 "$TXT" 'http_req_failed.rate') | $(metrica_k6 "$TXT" 'tx_ok.count') | ${PG:-?} | ${MG:-?} |"
  echo
  echo "Distribución de carga (k6):"
  echo
  echo '```'
  grep -E '^reparto_' "$TXT" | grep '\.count='
  echo '```'
} > "$INFORME"
log "Informe generado: $INFORME"
cat "$INFORME"
