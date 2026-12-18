#!/usr/bin/env bash
# Starts a service that is not running (exited, dead, created) with `docker compose up -d`.
# Restarts a running service that is unhealthy (the API no longer answers /health) with
# `docker compose restart`, since `up -d` leaves a running container alone; but never Postgres:
# an unhealthy database is only reported (crash recovery and long migrations must not be cut).
# An API still starting (migrations) is left alone for its health check's start period (10 min);
# a longer migration needs the timer stopped (`systemctl stop pickleague-watchdog.timer`), as for
# the worker.
# Restarts the worker when it has not heartbeated for 5 min.
# Runs every 2 minutes (pickleague-watchdog.timer); what it does lands in the journal.
set -uo pipefail
cd "$(dirname "$0")/.."
for svc in postgres api worker caddy; do
  id=$(docker compose ps -aq "$svc")
  [ -z "$id" ] && continue
  state=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id")
  case "$state" in
    "running "|"running healthy"|"running starting") ;;
    "running unhealthy")
      if [ "$svc" = postgres ]; then
        echo "watchdog: postgres is unhealthy, not restarted automatically"
      else
        echo "watchdog: $svc is unhealthy, restarting"; docker compose restart "$svc"
      fi
      ;;
    *) echo "watchdog: $svc is '$state', restarting"; docker compose up -d "$svc" ;;
  esac
done
# The worker has no HTTP endpoint: its platform loops heartbeat into worker_status every 30 s.
# Only judged once it has been up for 5 minutes (the rows may be older than its start).
wid=$(docker compose ps -q worker)
[ -z "$wid" ] && exit 0
started=$(date -d "$(docker inspect -f '{{.State.StartedAt}}' "$wid")" +%s)
[ $(( $(date +%s) - started )) -lt 300 ] && exit 0
age=$(docker compose exec -T postgres psql -U pickleague -d pickleague -tAc \
  "select coalesce(extract(epoch from now() - max(heartbeat_at))::int, -1) from worker_status" 2>/dev/null)
if [ -n "$age" ] && [ "$age" -gt 300 ]; then
  echo "watchdog: worker heartbeat ${age}s old, restarting it"
  docker compose restart worker
fi
