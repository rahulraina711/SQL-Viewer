#!/usr/bin/env bash
# Serve SQL Viewer to other devices on your local network (Wi-Fi).
#
#   ./serve.sh          # port 8080
#   ./serve.sh 9000     # custom port
#
# Stop with Ctrl+C.
set -euo pipefail

PORT="${1:-8080}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "Invalid port: $PORT" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required but was not found." >&2
  exit 1
fi

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port $PORT is already in use. Try: ./serve.sh $((PORT + 1))" >&2
  exit 1
fi

# Find this machine's LAN address (Wi-Fi first, then Ethernet, then anything).
IP=""
for iface in en0 en1 en2; do
  IP="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"
  [[ -n "$IP" ]] && break
done
if [[ -z "$IP" ]]; then
  IP="$(ifconfig 2>/dev/null | awk '/inet / && $2 != "127.0.0.1" { print $2; exit }')"
fi

echo
echo "  SQL Viewer is being served from: $DIR"
echo
echo "  On this Mac:            http://localhost:$PORT"
if [[ -n "$IP" ]]; then
  echo "  On other devices:       http://$IP:$PORT"
else
  echo "  (Couldn't detect a LAN IP — are you connected to Wi-Fi?)"
fi
echo
echo "  Both devices must be on the same Wi-Fi. Press Ctrl+C to stop."
echo

cd "$DIR"
exec python3 -m http.server "$PORT" --bind 0.0.0.0
