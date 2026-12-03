#!/bin/bash
# What: downloads Spectra's private data pack from the data-pack bucket into the app's data/ folder (data/Sample data and data/spectra).
# Who calls it: infra/ec2/setup.sh before the first seed, and infra/ec2/reset-demo.sh. Runs as root; the server's role may only read the bucket.
# To extend: the laptop side is scripts/spectra/upload-pack.ts ("pack/" prefix = data/). No bucket or an empty one leaves the synthetic demo.
set -euo pipefail

APP_DIR=/opt/orderflow/app
# shellcheck disable=SC1091
source /etc/orderflow/stack.env

bucket=$(aws ssm get-parameter --region "$AWS_REGION" --name /orderflow/data-pack-bucket --query Parameter.Value --output text 2>/dev/null || true)
if [ -z "$bucket" ] || [ "$bucket" = "None" ]; then
  echo "No data-pack bucket in this stack: the demo stays synthetic."
  exit 0
fi

download=$(mktemp -d)
trap 'rm -rf "$download"' EXIT
aws s3 sync "s3://$bucket/pack/" "$download" --region "$AWS_REGION" --only-show-errors
if [ ! -f "$download/spectra/scenario.json" ]; then
  echo "The data-pack bucket $bucket is empty: the demo stays synthetic. Upload the pack with npm run pack:upload on a team laptop."
  exit 0
fi

# Replace the old copy as a whole, so a file removed from the pack is removed here too.
rm -rf "$APP_DIR/data/spectra" "$APP_DIR/data/Sample data"
mv "$download/spectra" "$APP_DIR/data/spectra"
mv "$download/Sample data" "$APP_DIR/data/Sample data"
# Client data: readable by the app's user only.
chown -R orderflow:orderflow "$APP_DIR/data/spectra" "$APP_DIR/data/Sample data"
chmod -R go-rwx "$APP_DIR/data/spectra" "$APP_DIR/data/Sample data"
echo "Spectra's data pack loaded from s3://$bucket/pack/ ($(find "$APP_DIR/data/spectra" "$APP_DIR/data/Sample data" -type f | wc -l) files)."
