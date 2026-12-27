#!/usr/bin/env bash
# With --isolated, run the production application against a disposable database
# and live Cognito. Otherwise use a tunnel to an empty synthetic rehearsal roster.
set -euo pipefail
cd "$(dirname "$0")/../.."
export AWS_REGION=ap-southeast-1 AWS_DEFAULT_REGION=ap-southeast-1
export STACK_NAME=${STACK_NAME:-orderflow}
export DATA_PACK=synthetic DATABASE_URL=file:./storage/identity-test/orderflow.db STORAGE_DIR=storage/identity-test AUTH_MODE=cognito
mkdir -p "$STORAGE_DIR"
output() {
  aws cloudformation describe-stacks --stack-name "$STACK_NAME-identity" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
COGNITO_POOL_ID=$(output PoolId)
COGNITO_CLIENT_ID=$(output ClientId)
COGNITO_DOMAIN=$(output Domain)
APP_BASE_URL=$(output Origin)
APPROVAL_LINK_SECRET=$(openssl rand -hex 32)
export COGNITO_POOL_ID COGNITO_CLIENT_ID COGNITO_DOMAIN APP_BASE_URL APPROVAL_LINK_SECRET
[[ "$APP_BASE_URL" == http://localhost:3230 ]] || exit 2
if [[ "${1:-}" != --isolated ]]; then
  [[ $# -eq 0 || ( $# -eq 1 && "$1" == --journey ) ]] || exit 2
  curl --silent --fail --max-time 10 "$APP_BASE_URL/api/health" >/dev/null
  npx tsx scripts/aws/smoke-auth.ts --remote "$@"
  exit
fi
shift
[[ $# -eq 0 || ( $# -eq 1 && "$1" == --journey ) ]] || exit 2
umask 077
workspace=$(mktemp -d "$PWD/storage/identity-test/journey.XXXXXXXX")
server=
cleanup_journey() {
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null || true
    # Browsers reconnecting to localhost may leave a keep-alive connection open.
    # Only terminate the temporary child started by this smoke run.
    for attempt in $(seq 1 20); do
      kill -0 "$server" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf -- "$workspace"
}
trap cleanup_journey EXIT
export DATABASE_URL="file:$workspace/orderflow.db" STORAGE_DIR="$workspace/files"
export STORAGE_BACKEND=local NOTIFIER=outbox BEDROCK_DAILY_CALLS=0 NEXT_TELEMETRY_DISABLED=1
unset QUEUE_URL TICK_URL AI_PARAMETER_PREFIX MAIL_QUEUE_URL MAIL_BUCKET ORDERFLOW_SNAPSHOT_ID ORDERFLOW_ENV
ORDERFLOW_ACTIVATION_ID=$(openssl rand -hex 16)
export ORDERFLOW_ACTIVATION_ID
mkdir "$workspace/site" "$STORAGE_DIR"
cp -R src public package.json next.config.ts tsconfig.json "$workspace/site/"
# Match infra/publish.py. Unit tests depend on helpers outside the packaged application.
find "$workspace/site/src" -type f -name '*.test.ts' -delete
if [[ "${1:-}" == --journey ]]; then
  # Start with historical approvals, then switch to today's reference data.
  # Never seed the remote assessment or a developer's existing database.
  NAVISION_DIR="$PWD/data/navision" INBOX_DIR="$PWD/data/inbox" \
    node_modules/.bin/tsx scripts/seed.ts --synthetic --initialize >/dev/null
else
  touch "$workspace/orderflow.db"
  node_modules/.bin/prisma migrate deploy >/dev/null
fi
node_modules/.bin/tsx scripts/aws/import-reference.ts >/dev/null
node_modules/.bin/next build "$workspace/site" >"$workspace/build.log" || { tail -25 "$workspace/build.log"; exit 1; }
node_modules/.bin/next start "$workspace/site" -H 127.0.0.1 -p 3230 >"$workspace/app.log" 2>&1 &
server=$!
for attempt in $(seq 1 40); do
  kill -0 "$server" 2>/dev/null || { echo 'Test server failed to start. Check that port 3230 is free.' >&2; exit 1; }
  if curl -fs --max-time 3 "$APP_BASE_URL/api/health" | grep -q "$ORDERFLOW_ACTIVATION_ID"; then
    node_modules/.bin/tsx scripts/aws/smoke-auth.ts --isolated "$@"
    exit
  fi
  sleep 1
done
echo 'Isolated server did not become ready.' >&2
exit 1
