#!/bin/bash
# What: puts the AWS demo back to its starting state: downloads the latest data pack, empties the database and replays the demo history.
# Who calls it: a person, through Session Manager or Run Command (installed as /usr/local/bin/orderflow-reset-demo). Never automatic: it wipes the data.
# To extend: the seed itself is scripts/seed.ts; with the Spectra pack present it loads the Spectra demo, otherwise the synthetic one.
set -euo pipefail

APP_DIR=/opt/orderflow/app
RDS_CA=/etc/orderflow/rds-global-bundle.pem
as_app() { sudo -u orderflow -H env NODE_EXTRA_CA_CERTS="$RDS_CA" PATH="/opt/node/bin:/usr/bin:/bin" bash -c "cd $APP_DIR && $1"; }

echo "== $(date -u +%FT%TZ) resetting the demo"
bash "$APP_DIR/infra/ec2/load-data-pack.sh"
# The seed connects to the database: make sure .env has the current (rotated) password.
bash "$APP_DIR/infra/ec2/refresh-db-credentials.sh"
# The replayed history's messages stay in the Outbox only (as on first boot); only what happens from now on is emailed.
as_app "NOTIFIER=outbox npm run seed -- --reset-mysql"
# The app chooses its data pack (DATA_PACK=auto) when it starts, so restart it to pick up a pack that was just loaded.
systemctl restart orderflow
echo "== $(date -u +%FT%TZ) demo reset"
