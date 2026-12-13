#!/bin/bash
# What: puts the AWS demo back to its starting state: downloads the latest data pack, empties the database and replays the demo history.
# Who calls it: a person, through Session Manager or Run Command (installed as /usr/local/bin/orderflow-reset-demo). Never automatic: it wipes the data.
# To extend: the seed itself is scripts/seed.ts; with the Spectra pack present it loads the Spectra demo, otherwise the synthetic one.
#   Usage: orderflow-reset-demo [story3]   (story3: only Story 3's history and Inbox documents, for a focused demo)
set -euo pipefail

APP_DIR=/opt/orderflow/app
RDS_CA=/etc/orderflow/rds-global-bundle.pem
as_app() { sudo -u orderflow -H env NODE_EXTRA_CA_CERTS="$RDS_CA" PATH="/opt/node/bin:/usr/bin:/bin" bash -c "cd $APP_DIR && $1"; }

# Only known focus words are accepted, so nothing else can reach the seed's command line.
case "${1:-}" in
  "") focus="" ;;
  story3) focus="--focus=3" ;;
  *) echo "Usage: orderflow-reset-demo [story3]" >&2; exit 2 ;;
esac

echo "== $(date -u +%FT%TZ) resetting the demo ${1:-(full)}"
bash "$APP_DIR/infra/ec2/load-data-pack.sh"
# The seed connects to the database: make sure .env has the current (rotated) password.
bash "$APP_DIR/infra/ec2/refresh-db-credentials.sh"
# The replayed history's messages stay in the Outbox only (as on first boot); only what happens from now on is emailed.
as_app "NOTIFIER=outbox npm run seed -- --reset-mysql $focus"
# The app chooses its data pack (DATA_PACK=auto) when it starts, so restart it to pick up a pack that was just loaded.
systemctl restart orderflow
echo "== $(date -u +%FT%TZ) demo reset"
