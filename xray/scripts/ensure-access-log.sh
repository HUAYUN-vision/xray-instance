#!/bin/bash
# Point the access log at tmpfs. error and loglevel are left as they are.
set -euo pipefail
exec node /app/dist/visits/visit-cli.js ensure-access /xray/data/config.json /dev/shm/xray-access.log
