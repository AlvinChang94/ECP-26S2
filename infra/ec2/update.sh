#!/bin/bash
# What: brings the running server up to the latest commit of its branch: fetch, install, apply new database migrations, build, restart.
# Who calls it: the deploy job in .github/workflows/ci.yml (through Systems Manager Run Command), or a person in a Session Manager shell.
# To extend: never seed here. The seed empties the tables; it runs on first boot (infra/ec2/setup.sh) or when a person runs orderflow-reset-demo.
set -euo pipefail

APP_DIR=/opt/orderflow/app
RDS_CA=/etc/orderflow/rds-global-bundle.pem
# shellcheck disable=SC1091
source /etc/orderflow/stack.env
as_app() { sudo -u orderflow -H env NODE_EXTRA_CA_CERTS="$RDS_CA" PATH="/opt/node/bin:/usr/bin:/bin" bash -c "cd $APP_DIR && $1"; }

echo "== $(date -u +%FT%TZ) updating to the latest $REPO_BRANCH"
# checkout -B also follows a change of branch (REPO_BRANCH in /etc/orderflow/stack.env).
as_app "git fetch --quiet origin $REPO_BRANCH && git checkout --quiet -B $REPO_BRANCH origin/$REPO_BRANCH"
as_app "npm ci"
# The database password may have been rotated since the last start; migrations need the current one.
bash "$APP_DIR/infra/ec2/refresh-db-credentials.sh"
# Prisma reads DATABASE_URL from the environment; load it from .env for this one command.
as_app "set -a && source .env && set +a && npx prisma migrate deploy --config prisma.mysql.config.ts"
as_app "npm run build"
bash "$APP_DIR/infra/ec2/install-commands.sh"
systemctl restart orderflow
echo "== $(date -u +%FT%TZ) done: $(as_app 'git log -1 --format=%h\ %s')"
