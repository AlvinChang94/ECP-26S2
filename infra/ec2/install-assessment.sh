#!/bin/bash
# Run via SSM from a verified release. Service configuration lives outside of each build.
set -euo pipefail
digest=$1
config=$2
[[ "$digest" =~ ^[0-9a-f]{64}$ ]]
base=/opt/orderflow-assessment
next="$base/releases/$digest"
ca="$base/rds-ca.pem"
export PATH=/opt/node/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
export NEXT_TELEMETRY_DISABLED=1
exec 9>/var/lock/orderflow-release
flock -n 9
install -d -m 755 "$base" "$base/releases"
id ofapp >/dev/null 2>&1 || useradd -m -r -s /sbin/nologin ofapp
id ofworker >/dev/null 2>&1 || useradd -m -r -s /sbin/nologin ofworker
if ! command -v node >/dev/null; then
  dnf install -y gcc-c++ make python3 tar xz
  file=node-v22.15.0-linux-x64.tar.xz
  curl -fsSLO "https://nodejs.org/dist/v22.15.0/$file"
  curl -fsSL https://nodejs.org/dist/v22.15.0/SHASUMS256.txt | grep " $file\$" | sha256sum -c -
  install -d /opt/node
  tar -xJf "$file" -C /opt/node --strip-components=1
fi
if [[ ! -e /swapfile ]] && [[ $(swapon --noheadings | wc -l) -eq 0 ]]; then
  dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo "/swapfile none swap sw 0 0" >> /etc/fstab
fi
curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o "$ca.new"
chmod 644 "$ca.new"
mv "$ca.new" "$ca"
# Reclaim retired builds before npm needs space. Both retained builds and
# the requested digest (if already complete) survive this pass.
pruner="$(dirname "$config")/infra/ec2/prune.py"
python3 -I "$pruner" assessment --pending "$digest"
old=$(readlink -e "$base/current" || true)
run_app() { runuser -u ofapp -- env HOME=/home/ofapp PATH="$PATH" NODE_EXTRA_CA_CERTS="$ca" NEXT_TELEMETRY_DISABLED=1 "$@"; }
cleanup() {
  rm -f "$base/bootstrap.json" "$base/$digest.new"
  if [[ ! -f "$next/.built" && "$next" != "$old" ]]; then rm -rf -- "$next"; fi
}
trap cleanup EXIT
if [[ ! -f "$next/.built" ]]; then
  install -d -m 755 -o ofapp -g ofapp "$next"
  tar -xzf release.tar.gz -C "$next" --no-same-owner
  chown -R ofapp:ofapp "$next"
  cd "$next"
  run_app npm ci --no-audit --no-fund
  run_app npm run build
  chown -R root:root "$next"
  chmod -R a+rX "$next"
  install -d -o ofapp -g ofapp "$next/.next/cache"
  chown -R ofapp:ofapp "$next/.next/cache"
  touch "$next/.built"
fi
cd "$next"
install -m 600 -o ofapp "$config" "$base/bootstrap.json"
install -m 600 -o ofapp /dev/null "$base/$digest.new"
run_app node infra/ec2/assessment-db.mjs "$base/bootstrap.json" "$base/$digest.new"
chown root:root "$base/$digest.new"
chmod 600 "$base/$digest.new"
rm -f "$base/bootstrap.json"
for service in web worker; do
  runtime=
  user=ofapp
  cmd="/opt/node/bin/node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3230"
  if [ "$service" = worker ]; then
    user=ofworker
    runtime=RuntimeDirectory=orderflow-worker
    cmd="/opt/node/bin/node --import tsx scripts/aws/worker.ts"
  fi
  cat > "/etc/systemd/system/orderflow-$service.service" <<UNIT
[Unit]
Description=OrderFlow assessment $service
After=network-online.target
StartLimitIntervalSec=0

[Service]
User=$user
$runtime
RuntimeDirectoryMode=0750
WorkingDirectory=$base/current
EnvironmentFile=$base/runtime.env
Environment=PATH=$PATH
Environment=NODE_ENV=production
Environment=NODE_EXTRA_CA_CERTS=$ca
Environment=NEXT_TELEMETRY_DISABLED=1
ExecStart=$cmd
Restart=always
RestartSec=10
TimeoutStopSec=90
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
UNIT
done
systemctl daemon-reload
systemctl enable orderflow-web orderflow-worker
install -m 700 "$(dirname "$config")/infra/ec2/activate.py" "$base/activate.py.new"
mv "$base/activate.py.new" "$base/activate.py"
python3 -I "$base/activate.py" "$next" "$base/$digest.new"
# activate.py only returns after the web app and worker pass readiness and
# the old activation has become the rollback target.
python3 -I "$pruner" assessment
