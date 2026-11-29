#!/bin/bash
# Point the access log at tmpfs. error stays as it is.
# loglevel none turns the access log off as well, so that value becomes warning.
set -euo pipefail
exec node /app/dist/visits/visit-cli.js ensure-access /xray/data/config.json /dev/shm/xray-access.log
