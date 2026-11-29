#!/bin/bash
# Prints the pending visit batch. Empty stdout means the buffer is empty, which is not an error.
# stderr stays empty: POST /commands answers 400 when a command writes to stderr.
set -euo pipefail
exec node /app/dist/visits/visit-cli.js pull
