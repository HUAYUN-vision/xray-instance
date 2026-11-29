#!/bin/bash

set -e

TMP_CONFIG="/tmp/config.json"
PRIVATE_KEY_FILE="/xray/data/private.key"
SHORT_ID_FILE="/xray/data/short_id.key"
SERVER_NAME_FILE="/xray/data/server.name"
PORT_FILE="/xray/data/server.port"

# === XRAY_PORT INIT ===
XRAY_PORT=${XRAY_PORT:-443}
mkdir -p "$(dirname "$PORT_FILE")"
echo "$XRAY_PORT" > "$PORT_FILE"

cd /xray/scripts
bash ./init-short-id.sh
bash ./init-server-name.sh
bash ./init-keys.sh
bash ./init-config.sh
# Existing configs keep their error log and loglevel; only the access path is updated.
bash ./ensure-access-log.sh

PRIVATE_KEY=$(tr -d '\n' < "$PRIVATE_KEY_FILE")
SHORT_ID=$(tr -d '\n' < "$SHORT_ID_FILE")
SERVER_NAME=$(tr -d '\n' < "$SERVER_NAME_FILE")

# === CONFIG GENERATION ===
sed -e "s/\"XRAY_PORT\"/$XRAY_PORT/g" \
    -e "s/\"PRIVATE_KEY\"/\"$PRIVATE_KEY\"/g" \
    -e "s/\"SHORT_ID\"/\"$SHORT_ID\"/g" \
    -e "s/SERVER_NAME/$SERVER_NAME/g" \
    /xray/data/config.json > $TMP_CONFIG

xray -config $TMP_CONFIG &
XRAY_PID=$!

# Separate process: if the collector dies, Xray and the API keep running.
# The log stays on tmpfs and is truncated by size, so a gap only loses visits.
node /app/dist/visits/visit-collector.js &

sleep 3

bash ./init-users.sh

# API_PORT (старый docker-compose) имеет приоритет над PORT
export PORT="${API_PORT:-${PORT:-3000}}"

echo "Starting NestJS on port $PORT..."
node /app/dist/main &

sleep 2

wait $XRAY_PID