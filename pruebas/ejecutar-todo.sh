#!/usr/bin/env bash
# Ejecuta la batería completa de pruebas en orden y deja los informes .md en
# pruebas/resultados/. Duración aproximada: 35-40 minutos.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
bash "$DIR/caos/00-linea-base.sh" 20 2m
bash "$DIR/caos/01-caida-contenedores.sh"
bash "$DIR/caos/02-fallos-red.sh"
bash "$DIR/caos/03-sobrecarga.sh" 150
bash "$DIR/caos/04-estres-usuarios.sh" progresivo
echo
echo "Informes generados en $DIR/resultados/"
ls -1 "$DIR/resultados/"*.md
