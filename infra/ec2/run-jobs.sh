#!/bin/bash
# What: asks the running app to do its due jobs (SPR reminders and hand-overs, payment and document reminders, alerts).
# Who calls it: Amazon EventBridge Scheduler, through Systems Manager Run Command (infra/orderflow.yaml, JobsSchedule). Installed as /usr/local/bin/orderflow-run-jobs.
# To extend: the jobs themselves are runDueJobs() in src/services/jobs.ts; this only calls /api/jobs/run on this server.
set -euo pipefail

# RDS rotates the database password every 7 days. Pick up a new one within one run (the app restarts only when it changed).
if refresh=$(/usr/local/bin/orderflow-refresh-db --restart-if-changed 2>&1); then
  echo "$refresh"
else
  echo "warning: could not refresh the database password: $refresh" >&2
fi
case "$refresh" in
  *restarted*)
    for attempt in $(seq 1 30); do
      curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:3000/sign-in && break
      sleep 2
    done
    ;;
esac

secret=$(grep '^JOBS_SECRET=' /opt/orderflow/app/.env | cut -d= -f2- | tr -d '"')
curl -fsS --max-time 50 -X POST -H "x-orderflow-jobs-secret: $secret" http://127.0.0.1:3000/api/jobs/run
echo
