#!/usr/bin/env bash
# =============================================================================
# Escenario 1 - Caída abrupta de contenedores (Chaos Testing)
#
# Con tráfico activo (k6 de fondo + sondas de usuario cada 250 ms) se ejecuta
# `docker kill` sobre:
#   1. una réplica del Módulo B           (modulo-b-1)
#   2. una réplica del Módulo C           (modulo-c-1)
#   3. una réplica del Gateway            (gateway-1)
#   4. el nodo PRIMARIO de PostgreSQL     (líder actual según Patroni)
#   5. el nodo PRIMARIO de MongoDB        (PRIMARY actual del Replica Set)
#
# Para cada caso se mide:
#   - Detección: tiempo hasta que el balanceador retira el nodo / hasta que
#     el orquestador de BD promueve un nuevo primario.
#   - RTO de servicio: tiempo hasta que las transacciones vuelven a completarse
#     después de la última falla observada (0 = transparente para el usuario).
#   - Sondas fallidas, p95 y máximo de latencia de las sondas.
#   - Reincorporación: tiempo desde `docker start` hasta volver al pool/clúster.
#
# Uso:  bash pruebas/caos/01-caida-contenedores.sh [--sin-carga] [--solo app|bd]
# =============================================================================
source "$(dirname "$0")/lib.sh"

CON_CARGA=1
SOLO=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --sin-carga) CON_CARGA=0 ;;
    --solo) SOLO="$2"; shift ;;
  esac
  shift
done

verificar_entorno
INFORME="$RESULTADOS/01-caida-contenedores-$FECHA.md"
{
  echo "# Escenario 1 - Caída abrupta de contenedores ($FECHA)"
  echo
  echo "| Caso | Contenedor detenido (docker kill) | Detección (s) | RTO servicio (s) | Sondas fallidas / total | p95 sondas (ms) | Máx. sondas (ms) | Reincorporación (s) |"
  echo "|---|---|---|---|---|---|---|---|"
} > "$INFORME"

srv_fuera() { local e; e=$(estado_srv "$1" "$2" "$3"); [[ -n "$e" && "$e" != UP* ]]; }
srv_arriba() { [[ "$(estado_srv "$1" "$2" "$3")" == "UP" ]]; }
pg_lider_distinto() { local l; l=$(valor pg_lider); [[ -n "$l" && "$l" != "$1" ]]; }
pg_miembro_replica() { resumen | grep -Eq "^pg\.$1=(replica|sync_standby)\|(running|streaming)"; }
mongo_primario_distinto() { local p; p=$(valor mongo_primario); [[ -n "$p" && "$p" != "$1" ]]; }
mongo_secundario() { resumen | grep -q "^mongo\.$1=SECONDARY"; }

escribir_fila() { # caso contenedor det_ms t_kill sondas reinc_ms
  local caso=$1 cont=$2 det=$3 tkill=$4 archivo=$5 reinc=$6
  read -r total fallidas rto p95 max < <(analizar_sondas "$archivo" "$tkill")
  echo "| $caso | \`$cont\` | $(seg "$det") | $(seg "$rto") | $fallidas / $total | $p95 | $max | $(seg "$reinc") |" >> "$INFORME"
  log "  -> detección $(seg "$det") s, RTO $(seg "$rto") s, sondas fallidas $fallidas/$total, reincorporación $(seg "$reinc") s"
}

caso_replica() { # caso contenedor lb backend
  local caso=$1 cont=$2 lb=$3 backend=$4
  local sondas="$RESULTADOS/sondas-$cont-$FECHA.txt"
  log "CASO: $caso -> docker kill $cont"
  esperar 60 srv_arriba "$lb" "$backend" "$cont" >/dev/null
  iniciar_sondas "$sondas"; sleep 5
  local tkill; tkill=$(now_ms)
  docker kill "$cont" >/dev/null
  local det; det=$(esperar 30 srv_fuera "$lb" "$backend" "$cont")
  sleep 15
  docker start "$cont" >/dev/null
  local reinc; reinc=$(esperar 120 srv_arriba "$lb" "$backend" "$cont")
  sleep 3; detener_sondas
  escribir_fila "$caso" "$cont" "$det" "$tkill" "$sondas" "$reinc"
  sleep 10
}

caso_pg() {
  local lider; lider=$(valor pg_lider)
  [[ -z "$lider" ]] && { log "No hay líder PostgreSQL; se omite el caso"; return; }
  local sondas="$RESULTADOS/sondas-pg-$FECHA.txt"
  log "CASO: Primario PostgreSQL -> docker kill $lider"
  iniciar_sondas "$sondas"; sleep 5
  local tkill; tkill=$(now_ms)
  docker kill "$lider" >/dev/null
  local det; det=$(esperar 90 pg_lider_distinto "$lider")
  log "  nuevo líder: $(valor pg_lider)"
  sleep 15
  docker start "$lider" >/dev/null
  local reinc; reinc=$(esperar 180 pg_miembro_replica "$lider")
  sleep 3; detener_sondas
  escribir_fila "Primario PostgreSQL (Patroni)" "$lider" "$det" "$tkill" "$sondas" "$reinc"
  sleep 10
}

caso_mongo() {
  local prim; prim=$(valor mongo_primario)
  [[ -z "$prim" ]] && { log "No hay PRIMARY MongoDB; se omite el caso"; return; }
  local cont=${prim%%:*}
  local sondas="$RESULTADOS/sondas-mongo-$FECHA.txt"
  log "CASO: Primario MongoDB -> docker kill $cont"
  iniciar_sondas "$sondas"; sleep 5
  local tkill; tkill=$(now_ms)
  docker kill "$cont" >/dev/null
  local det; det=$(esperar 90 mongo_primario_distinto "$prim")
  log "  nuevo primario: $(valor mongo_primario)"
  sleep 15
  docker start "$cont" >/dev/null
  local reinc; reinc=$(esperar 180 mongo_secundario "$prim")
  sleep 3; detener_sondas
  escribir_fila "Primario MongoDB (Replica Set)" "$cont" "$det" "$tkill" "$sondas" "$reinc"
  sleep 10
}

trap 'detener_sondas 2>/dev/null; docker stop k6-fondo >/dev/null 2>&1' INT TERM

(( CON_CARGA )) && iniciar_carga_fondo caida-contenedores 20

if [[ -z "$SOLO" || "$SOLO" == "app" ]]; then
  caso_replica "Réplica Módulo B" modulo-b-1 lb-interno-1 be_modulo_b
  caso_replica "Réplica Módulo C" modulo-c-1 lb-interno-1 be_modulo_c
  caso_replica "Réplica Gateway (Módulo A)" gateway-1 lb-externo be_gateways
fi
if [[ -z "$SOLO" || "$SOLO" == "bd" ]]; then
  caso_pg
  caso_mongo
fi

(( CON_CARGA )) && detener_carga_fondo "$INFORME"

{
  echo
  echo "_Detección_: para réplicas, tiempo hasta que HAProxy marca el servidor fuera del pool (health check cada 2 s, 2 fallos)."
  echo "Para BD, tiempo hasta que el resumen del gateway informa un nuevo primario."
  echo "_RTO servicio_: tiempo desde el kill hasta la primera transacción exitosa posterior a la última fallida (0 = sin errores visibles)."
} >> "$INFORME"

log "Informe generado: $INFORME"
cat "$INFORME"
