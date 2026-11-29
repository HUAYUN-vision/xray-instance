#!/bin/bash
# Drops pending.json after the orchestrator has stored the batch. Repeating this is success.
set -euo pipefail
exec node /app/dist/visits/visit-cli.js ack
