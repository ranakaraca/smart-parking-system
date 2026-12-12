#!/usr/bin/env bash
# Build and (re)start the API on the EC2 server. Safe to run on every update.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env ] || { echo ".env missing — copy .env.example to .env and fill it in"; exit 1; }

sudo docker compose up -d --build
echo "Waiting for the API to start..."
for i in $(seq 1 30); do
  if curl -fs http://127.0.0.1:8080/actuator/health >/dev/null; then
    echo "API is up:"; curl -s http://127.0.0.1:8080/actuator/health; echo
    PUBLIC_IP=$(curl -fs --max-time 2 http://checkip.amazonaws.com || echo "<EC2_PUBLIC_IP>")
    echo "Public URL: http://${PUBLIC_IP}/api/spots"
    exit 0
  fi
  sleep 3
done
echo "API did not become healthy — check logs with: sudo docker compose logs -f api"
exit 1
