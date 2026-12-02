#!/usr/bin/env bash
# =============================================================================
# Escenario 2 - Fallos y degradación en la comunicación de red
#
# Se usa `tc netem` (emulador de red del kernel Linux) ejecutado desde un
# contenedor auxiliar (nicolaka/netshoot) que comparte el namespace de red del
# contenedor víctima, y `docker network disconnect` para particiones.
#
#  2a. Latencia alta: +300 ms (±50 ms) en modulo-b-1
#  2b. Pérdida de paquetes: 30 % en modulo-b-2
#  2c. Servicio colgado: `docker pause` de TODAS las réplicas del Módulo C
#      -> timeouts, reintentos con backoff exponencial y apertura del
#         Circuit Breaker en los gateways; auditoría diferida.
#  2d. Partición de red del primario PostgreSQL (aislado de etcd y réplicas)
#      -> Patroni lo degrada (sin split-brain) y promueve la réplica.
#  2e. Partición de red del primario MongoDB -> pierde la mayoría, se degrada
#      y los otros dos nodos eligen un nuevo PRIMARY.
#
# Uso:  bash pruebas/caos/02-fallos-red.sh [--sin-carga] [--solo latencia|perdida|circuito|particion]
# =============================================================================
source "$(dirname "$0")/lib.sh"

NETSHOOT="${NETSHOOT:-nicolaka/netshoot:v0.13}"
RED_DATOS="${RED_DATOS:-nexo-datos}"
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
INFORME="$RESULTADOS/02-fallos-red-$FECHA.md"
{
  echo "# Escenario 2 - Fallos y degradación de red ($FECHA)"
  echo
  echo "| Caso | Falla inyectada | Sondas fallidas / total | p95 antes (ms) | p95 durante (ms) | Máx. (ms) | Detección / conmutación (s) | Observación |"
  echo "|---|---|---|---|---|---|---|---|"
} > "$INFORME"

netem() { # contenedor "reglas netem" | contenedor del
  local cont=$1; shift
  if [[ "$1" == "del" ]]; then
    docker run --rm --cap-add NET_ADMIN --network "container:$cont" "$NETSHOOT" \
      sh -c 'for i in $(ls /sys/class/net | grep -v lo); do tc qdisc del dev $i root 2>/dev/null; done; true'
  else
    docker run --rm --cap-add NET_ADMIN --network "container:$cont" "$NETSHOOT" \
      sh -c "for i in \$(ls /sys/class/net | grep -v lo); do tc qdisc replace dev \$i root netem $*; done; tc qdisc show"
  fi
}

p95_ventana() { # archivo desde hasta
  awk -v a="$2" -v b="$3" '$1>=a && $1<b {print $3}' "$1" | sort -n | awk '{v[NR]=$1} END {if (NR) {i=int((NR*95+99)/100); print v[i]} else print 0}'
}

fila() { # caso falla archivo t_ini t_fin det obs
  local caso=$1 falla=$2 archivo=$3 tini=$4 tfin=$5 det=$6 obs=$7
  local antes durante
  antes=$(p95_ventana "$archivo" 0 "$tini")
  durante=$(p95_ventana "$archivo" "$tini" "$tfin")
  read -r total fallidas _rto _p95 max < <(analizar_sondas "$archivo" "$tini")
  echo "| $caso | $falla | $fallidas / $total | $antes | $durante | $max | $det | $obs |" >> "$INFORME"
  log "  -> fallidas $fallidas/$total, p95 antes $antes ms, durante $durante ms"
}

caso_latencia() {
  local s="$RESULTADOS/sondas-latencia-$FECHA.txt"
  log "CASO 2a: +300ms de latencia en modulo-b-1"
  iniciar_sondas "$s"; sleep 15
  local t0; t0=$(now_ms)
  netem modulo-b-1 "delay 300ms 50ms distribution normal" >/dev/null
  sleep 45
  local t1; t1=$(now_ms)
  netem modulo-b-1 del >/dev/null
  sleep 5; detener_sondas
  fila "2a Latencia alta" "netem delay 300ms±50ms en modulo-b-1" "$s" "$t0" "$t1" "N/A" \
    "Round Robin sigue enviando 1/3 del tráfico a la réplica lenta; no hay errores, solo aumento de latencia"
}

caso_perdida() {
  local s="$RESULTADOS/sondas-perdida-$FECHA.txt"
  log "CASO 2b: 30% de pérdida de paquetes en modulo-b-2"
  iniciar_sondas "$s"; sleep 15
  local t0; t0=$(now_ms)
  netem modulo-b-2 "loss 30%" >/dev/null
  sleep 45
  local estado; estado=$(estado_srv lb-interno-1 be_modulo_b modulo-b-2)
  local t1; t1=$(now_ms)
  netem modulo-b-2 del >/dev/null
  sleep 5; detener_sondas
  fila "2b Pérdida de paquetes" "netem loss 30% en modulo-b-2" "$s" "$t0" "$t1" "N/A" \
    "Retransmisiones TCP + reintentos del gateway; estado HAProxy de la réplica al final: ${estado:-?}"
}

cb_abierto() { resumen | grep -Eq '^cb\.modulo_c=(ABIERTO|SEMI_ABIERTO)'; }
cb_cerrado() { resumen | grep -q '^cb\.modulo_c=CERRADO'; }
pendientes_cero() { [[ "$(valor auditorias_pendientes)" == "0" ]]; }

caso_circuito() {
  local s="$RESULTADOS/sondas-circuito-$FECHA.txt"
  log "CASO 2c: docker pause de modulo-c-1..3 (servicio colgado)"
  iniciar_sondas "$s"; sleep 10
  local t0; t0=$(now_ms)
  docker pause modulo-c-1 modulo-c-2 modulo-c-3 >/dev/null
  local det; det=$(esperar 60 cb_abierto)
  sleep 20
  local pend; pend=$(valor auditorias_pendientes)
  docker unpause modulo-c-1 modulo-c-2 modulo-c-3 >/dev/null
  local t1; t1=$(now_ms)
  local cierre; cierre=$(esperar 90 cb_cerrado)
  esperar 90 pendientes_cero >/dev/null
  sleep 3; detener_sondas
  fila "2c Servicio colgado + Circuit Breaker" "docker pause modulo-c-1..3 (≈30 s)" "$s" "$t0" "$t1" \
    "CB abierto en $(seg "$det") s; cerrado $(seg "$cierre") s tras recuperar" \
    "Transacciones confirmadas en PostgreSQL; auditorías diferidas en el gateway consultado: ${pend:-?} (se reenvían al recuperar)"
}

pg_lider_distinto() { local l; l=$(valor pg_lider); [[ -n "$l" && "$l" != "$1" ]]; }
mongo_primario_distinto() { local p; p=$(valor mongo_primario); [[ -n "$p" && "$p" != "$1" ]]; }

caso_particion() {
  local lider; lider=$(valor pg_lider)
  if [[ -n "$lider" ]]; then
    local s="$RESULTADOS/sondas-particion-pg-$FECHA.txt"
    log "CASO 2d: partición de red del primario PostgreSQL ($lider)"
    iniciar_sondas "$s"; sleep 10
    local t0; t0=$(now_ms)
    docker network disconnect "$RED_DATOS" "$lider"
    local det; det=$(esperar 90 pg_lider_distinto "$lider")
    sleep 10
    # El nodo aislado no debe seguir actuando como primario (prevención de split-brain)
    local rol; rol=$(docker exec "$lider" curl -s -m 3 http://localhost:8008/patroni | grep -o '"role": *"[a-z_]*"' | head -1)
    docker network connect --alias "$lider" "$RED_DATOS" "$lider"
    local t1; t1=$(now_ms)
    sleep 30; detener_sondas
    fila "2d Partición primario PostgreSQL" "network disconnect $lider de $RED_DATOS" "$s" "$t0" "$t1" \
      "nuevo líder en $(seg "$det") s" "Rol del nodo aislado tras la partición: ${rol:-desconocido}; nuevo líder: $(valor pg_lider)"
  fi

  local prim; prim=$(valor mongo_primario)
  if [[ -n "$prim" ]]; then
    local cont=${prim%%:*}
    local s2="$RESULTADOS/sondas-particion-mongo-$FECHA.txt"
    log "CASO 2e: partición de red del primario MongoDB ($cont)"
    iniciar_sondas "$s2"; sleep 10
    local t0; t0=$(now_ms)
    docker network disconnect "$RED_DATOS" "$cont"
    local det; det=$(esperar 90 mongo_primario_distinto "$prim")
    sleep 10
    local estado; estado=$(docker exec "$cont" mongosh --quiet --eval 'db.hello().isWritablePrimary' 2>/dev/null)
    docker network connect --alias "$cont" "$RED_DATOS" "$cont"
    local t1; t1=$(now_ms)
    sleep 30; detener_sondas
    fila "2e Partición primario MongoDB" "network disconnect $cont de $RED_DATOS" "$s2" "$t0" "$t1" \
      "nuevo primario en $(seg "$det") s" "¿Nodo aislado sigue siendo primario escribible?: ${estado:-?}; nuevo primario: $(valor mongo_primario)"
  fi
}

limpiar() {
  detener_sondas 2>/dev/null
  netem modulo-b-1 del >/dev/null 2>&1; netem modulo-b-2 del >/dev/null 2>&1
  docker unpause modulo-c-1 modulo-c-2 modulo-c-3 >/dev/null 2>&1
  docker stop k6-fondo >/dev/null 2>&1
}
trap limpiar INT TERM

docker pull -q "$NETSHOOT" >/dev/null
(( CON_CARGA )) && iniciar_carga_fondo fallos-red 20

[[ -z "$SOLO" || "$SOLO" == "latencia" ]] && caso_latencia
[[ -z "$SOLO" || "$SOLO" == "perdida" ]] && caso_perdida
[[ -z "$SOLO" || "$SOLO" == "circuito" ]] && caso_circuito
[[ -z "$SOLO" || "$SOLO" == "particion" ]] && caso_particion

(( CON_CARGA )) && detener_carga_fondo "$INFORME"

{
  echo
  echo "Parámetros de resiliencia del gateway: timeout 6 s por intento, 4 intentos con backoff exponencial 250/500/1000 ms + jitter,"
  echo "Circuit Breaker con umbral de 5 fallos consecutivos y 10 s abierto antes de pasar a SEMI_ABIERTO."
} >> "$INFORME"
log "Informe generado: $INFORME"
cat "$INFORME"
