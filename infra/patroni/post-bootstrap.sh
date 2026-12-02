#!/bin/bash
# Se ejecuta UNA sola vez, en el nodo que inicializa el clúster.
# Patroni entrega como argumento la cadena de conexión del superusuario.
set -euo pipefail

CONN="$1"
APP_DB_USER="${APP_DB_USER:-admin}"
APP_DB_PASSWORD="${APP_DB_PASSWORD:-password123}"
APP_DB_NAME="${APP_DB_NAME:-banco_db}"

psql "$CONN" -v ON_ERROR_STOP=1 -c "CREATE ROLE ${APP_DB_USER} WITH LOGIN PASSWORD '${APP_DB_PASSWORD}';"
psql "$CONN" -v ON_ERROR_STOP=1 -c "CREATE DATABASE ${APP_DB_NAME} OWNER ${APP_DB_USER};"
echo "post-bootstrap: base ${APP_DB_NAME} y rol ${APP_DB_USER} creados"
