#!/bin/zsh
# Runs this MCP server against a real, throwaway Technitium DNS Server. Never a live one.
#   scripts/test-server.sh run      start, test, stop
#   scripts/test-server.sh up | test | stop
#   scripts/test-server.sh remove   delete the virtual machine with everything in it
# Technitium runs in a container in its own colima machine ("technitium-check") that sees nothing of
# this Mac, answers on 127.0.0.1 only and starts empty every time, with Technitium's own first-start
# login (admin/admin). TECHNITIUM_IMAGE=docker.io/technitium/dns-server:14.3.0 tries another version.
set -eu
cd "$(dirname "$0")/.."
VM=technitium-check
PORT=15380
IMAGE=${TECHNITIUM_IMAGE:-docker.io/technitium/dns-server@sha256:eb48ac5c135f4ab936b536f74f853d53e15ab39ef37fdbc9598a089b90d9f245}  # 15.6.2

ctl() { colima nerdctl --profile $VM -- "$@"; }
stop() { colima stop --profile $VM > /dev/null 2>&1 || true; }

up() {
  colima status --profile $VM > /dev/null 2>&1 ||
    colima start --profile $VM --activate=false --runtime containerd --cpu 2 --memory 2 --disk 10 --mount none
  ctl rm -f check-technitium > /dev/null 2>&1 || true
  ctl run -d --name check-technitium -p 127.0.0.1:$PORT:5380 "$IMAGE" > /dev/null
  for i in {1..60}; do
    curl -fs -o /dev/null "http://127.0.0.1:$PORT/" && return
    sleep 1
  done
  ctl logs check-technitium | tail -20; echo "Technitium did not answer within a minute" >&2; return 1
}

check() {
  [ -d node_modules ] || npm ci --no-audit --no-fund --silent
  npm run build --silent
  TEST_TECHNITIUM_URL=http://127.0.0.1:$PORT node --test test/real-server.test.mjs
}

case ${1:-} in
  up) up ;;
  test) check ;;
  stop) stop ;;
  remove) stop; colima delete --force --profile $VM ;;
  run) trap stop EXIT; up; check ;;
  *) sed -n '2,9p' "$0"; exit 2 ;;
esac
