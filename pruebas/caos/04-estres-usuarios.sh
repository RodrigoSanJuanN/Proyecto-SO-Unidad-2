#!/usr/bin/env bash
# =============================================================================
# Escenario 4 - Estrés por demanda de usuarios
#
# Escalamiento progresivo de usuarios concurrentes (lecturas del dashboard +
# escrituras). En paralelo se muestrea `docker stats` cada 5 s para obtener el
# uso de CPU/RAM por contenedor, y se compara la distribución de peticiones
# entre réplicas (HAProxy stot antes/después).
#
# Uso: bash pruebas/caos/04-estres-usuarios.sh [progresivo|entregable2]
# =============================================================================
source "$(dirname "$0")/lib.sh"
PERFIL="${1:-progresivo}"
verificar_entorno

RUN_ID="ESTRES$FECHA"
INFORME="$RESULTADOS/04-estres-$PERFIL-$FECHA.md"
STATS="$RESULTADOS/docker-stats-$FECHA.csv"

resumen | grep '^srv\.' > "$RESULTADOS/.stot-antes"

echo "t,contenedor,cpu,mem_uso,mem_pct" > "$STATS"
(
  while true; do
    t=$(date +%H:%M:%S)
    docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.MemPerc}}' 2>/dev/null \
      | grep -E '^(lb-|gateway|frontend|modulo|pg-|etcd|mongo-[0-9])' | sed "s/^/$t,/" >> "$STATS"
    sleep 5
  done
) &
STATS_PID=$!
trap 'kill $STATS_PID 2>/dev/null' EXIT INT TERM

log "Estrés perfil=$PERFIL (RUN_ID=$RUN_ID)"
k6_run estres-usuarios.js PERFIL="$PERFIL" RUN_ID="$RUN_ID" | tee "$RESULTADOS/estres-$PERFIL-$FECHA-k6.log"
kill $STATS_PID 2>/dev/null

TXT="$RESULTADOS/estres-$PERFIL-$RUN_ID.txt"
resumen | grep '^srv\.' > "$RESULTADOS/.stot-despues"

{
  echo "# Escenario 4 - Estrés por demanda de usuarios, perfil \`$PERFIL\` ($FECHA)"
  echo
  echo "## Resultado global"
  echo
  echo "| Métrica | Valor |"
  echo "|---|---|"
  echo "| Peticiones HTTP totales | $(metrica_k6 "$TXT" 'http_reqs.count') |"
  echo "| Peticiones/s promedio | $(metrica_k6 "$TXT" 'http_reqs.rate') |"
  echo "| TPS escrituras confirmadas | $(metrica_k6 "$TXT" 'tx_ok.rate') |"
  echo "| Tasa de error HTTP | $(metrica_k6 "$TXT" 'http_req_failed.rate') |"
  echo "| Latencia p95 / p99 (ms) | $(metrica_k6 "$TXT" 'http_req_duration.p(95)') / $(metrica_k6 "$TXT" 'http_req_duration.p(99)') |"
  echo "| VUs máximos | $(metrica_k6 "$TXT" 'vus_max.max') |"
  echo
  echo "## Por etapa (para identificar el punto de quiebre)"
  echo
  echo "| Etapa (VUs objetivo) | Tasa de error | p95 (ms) |"
  echo "|---|---|---|"
  for et in $(grep -o 'http_req_failed{etapa:[^}]*}' "$TXT" | sed 's/.*etapa:\(.*\)}/\1/' | sort -t- -k1,1n | uniq); do
    e=$(metrica_k6 "$TXT" "http_req_failed{etapa:$et}.rate")
    p=$(metrica_k6 "$TXT" "http_req_duration{etapa:$et}.p(95)")
    echo "| $et | $e | $p |"
  done
  echo
  echo "Criterio de punto de quiebre: primera etapa con tasa de error > 5 % o p95 > 2000 ms."
  echo
  echo "## Uso de CPU / RAM por contenedor (docker stats, muestreo 5 s)"
  echo
  echo "| Contenedor | CPU prom. % | CPU máx. % | RAM máx. % | RAM máx. (uso) |"
  echo "|---|---|---|---|---|"
  awk -F, 'NR>1 {
      c=$2; cpu=$3; gsub("%","",cpu); cpu=cpu+0; mp=$5; gsub("%","",mp); mp=mp+0
      n[c]++; s[c]+=cpu; if (cpu>mx[c]) mx[c]=cpu; if (mp>mm[c]) { mm[c]=mp; mu[c]=$4 }
    } END { for (c in n) printf "| %s | %.1f | %.1f | %.1f | %s |\n", c, s[c]/n[c], mx[c], mm[c], mu[c] }' "$STATS" | sort
  echo
  echo "## Distribución efectiva de carga entre réplicas (peticiones atendidas según HAProxy)"
  echo
  echo "| Balanceador / backend / servidor | Peticiones durante la prueba |"
  echo "|---|---|"
  while IFS= read -r linea; do
    clave=${linea%%=*}
    despues=$(echo "$linea" | grep -o 'stot=[0-9]*' | cut -d= -f2)
    antes=$(grep "^$clave=" "$RESULTADOS/.stot-antes" | grep -o 'stot=[0-9]*' | cut -d= -f2)
    echo "| ${clave#srv.} | $(( ${despues:-0} - ${antes:-0} )) |"
  done < "$RESULTADOS/.stot-despues"
} > "$INFORME"
rm -f "$RESULTADOS/.stot-antes" "$RESULTADOS/.stot-despues"
log "Informe generado: $INFORME"
cat "$INFORME"
