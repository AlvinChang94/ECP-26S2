#!/bin/bash
# Installs the originals workspace alongside an already deployed OrderFlow stack.
set -euo pipefail

ARCHIVE=$1
RELEASE_ID=$2
[[ "$RELEASE_ID" =~ ^[a-f0-9]{64}$ ]]
printf '%s  %s\n' "$RELEASE_ID" "$ARCHIVE" | sha256sum --check --status

BASE=/opt/orderflow/presentation
APP=/opt/orderflow/app
RELEASE=$BASE/releases/$RELEASE_ID
RDS_CA=/etc/orderflow/rds-global-bundle.pem
PORT=3222
export PATH="/opt/node/bin:/usr/bin:/bin"

install -d -m 755 "$BASE" "$BASE/releases"
if [ ! -f "$RELEASE/.ready" ]; then
  install -d -m 755 "$RELEASE"
  tar -xzf "$ARCHIVE" --no-same-owner -C "$RELEASE"
  chown -R orderflow:orderflow "$RELEASE"
  cd "$RELEASE"
  sudo -u orderflow -H env PATH="$PATH" NODE_EXTRA_CA_CERTS="$RDS_CA" npm ci
  sudo -u orderflow -H env PATH="$PATH" node scripts/spectra/presentation-aws-env.cjs "$APP/.env" .env.presentation "$PORT"
  sudo -u orderflow -H env PATH="$PATH" NODE_EXTRA_CA_CERTS="$RDS_CA" npm run presentation:import
  sudo -u orderflow -H env PATH="$PATH" NODE_EXTRA_CA_CERTS="$RDS_CA" node --require ./scripts/spectra/presentation-env.cjs node_modules/next/dist/bin/next build
  touch "$RELEASE/.ready"
fi

ln -sfn "$RELEASE" "$BASE/current"
cat > /etc/systemd/system/orderflow-presentation.service <<UNIT
[Unit]
Description=OrderFlow original-document presentation workspace
After=network-online.target

[Service]
User=orderflow
WorkingDirectory=$BASE/current
Environment=NODE_ENV=production
Environment=NODE_EXTRA_CA_CERTS=$RDS_CA
Environment=PATH=/opt/node/bin:/usr/bin:/bin
ExecStartPre=/opt/node/bin/node scripts/spectra/presentation-aws-env.cjs $APP/.env .env.presentation $PORT
ExecStart=/opt/node/bin/node --require ./scripts/spectra/presentation-env.cjs node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port $PORT
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable orderflow-presentation.service
systemctl restart orderflow-presentation.service

for attempt in $(seq 1 24); do
  if curl --fail --silent --max-time 5 --output /dev/null "http://127.0.0.1:$PORT/sign-in"; then
    echo "Presentation workspace is ready on loopback port $PORT."
    exit 0
  fi
  sleep 5
done
echo "Presentation workspace did not become ready." >&2
journalctl -u orderflow-presentation.service -n 25 --no-pager >&2
exit 1
