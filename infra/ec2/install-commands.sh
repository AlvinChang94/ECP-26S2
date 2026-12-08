#!/bin/bash
# What: installs the server's orderflow-* commands and the systemd drop-in that refreshes the database password before every app start.
# Who calls it: infra/ec2/setup.sh (first boot) and infra/ec2/update.sh (every update), as root. Safe to run again.
# To extend: add a new command here once, instead of in both setup.sh and update.sh.
set -euo pipefail

APP_DIR=/opt/orderflow/app

install -m 755 "$APP_DIR/infra/ec2/run-jobs.sh" /usr/local/bin/orderflow-run-jobs
install -m 755 "$APP_DIR/infra/ec2/update.sh" /usr/local/bin/orderflow-update
install -m 755 "$APP_DIR/infra/ec2/reset-demo.sh" /usr/local/bin/orderflow-reset-demo
install -m 755 "$APP_DIR/infra/ec2/refresh-db-credentials.sh" /usr/local/bin/orderflow-refresh-db

# RDS rotates the database password every 7 days; the app must never start with an old copy.
# "+" runs it as root (it reads Secrets Manager and rewrites .env); "-" lets the app start anyway if Secrets Manager is unreachable.
install -d -m 755 /etc/systemd/system/orderflow.service.d
cat > /etc/systemd/system/orderflow.service.d/refresh-db-password.conf <<'UNIT'
[Service]
ExecStartPre=-+/usr/local/bin/orderflow-refresh-db
UNIT
systemctl daemon-reload
