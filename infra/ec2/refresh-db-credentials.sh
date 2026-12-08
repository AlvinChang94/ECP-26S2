#!/bin/bash
# What: writes the database password Secrets Manager currently holds into the app's .env (RDS rotates it every 7 days). Prints "changed" or "unchanged".
# Who calls it: systemd before every app start (drop-in from install-commands.sh), orderflow-run-jobs every 5 minutes with --restart-if-changed, and update.sh / reset-demo.sh before they touch the database.
# To extend: the URL format must match the one setup.sh writes on first boot (TLS parameters for Prisma's migration tool).
set -euo pipefail

APP_DIR=/opt/orderflow/app
ENV_FILE=$APP_DIR/.env
RDS_CA=/etc/orderflow/rds-global-bundle.pem
# shellcheck disable=SC1091
source /etc/orderflow/stack.env

secret=$(aws secretsmanager get-secret-value --region "$AWS_REGION" --secret-id "$DB_SECRET_ARN" --query SecretString --output text)
# Node does the URL encoding and the rewrite, so no password character can break shell quoting. Nothing secret is printed.
result=$(SECRET_JSON="$secret" DB_HOST="$DB_HOST" RDS_CA="$RDS_CA" ENV_FILE="$ENV_FILE" /opt/node/bin/node -e '
const fs = require("node:fs");
const { username, password } = JSON.parse(process.env.SECRET_JSON);
if (typeof username !== "string" || typeof password !== "string") throw new Error("The database secret has no username or password.");
const line = `DATABASE_URL="mysql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${process.env.DB_HOST}:3306/orderflow?sslaccept=strict&sslcert=${process.env.RDS_CA}"`;
const lines = fs.readFileSync(process.env.ENV_FILE, "utf8").split("\n");
const index = lines.findIndex((candidate) => candidate.startsWith("DATABASE_URL="));
if (index < 0) throw new Error("DATABASE_URL is missing from .env");
if (lines[index] === line) {
  process.stdout.write("unchanged");
} else {
  lines[index] = line;
  const temporary = `${process.env.ENV_FILE}.${process.pid}`;
  fs.writeFileSync(temporary, lines.join("\n"), { mode: 0o600 });
  fs.renameSync(temporary, process.env.ENV_FILE);
  process.stdout.write("changed");
}
')
chown orderflow:orderflow "$ENV_FILE" && chmod 600 "$ENV_FILE"
echo "database password in .env: $result"

if [ "$result" = "changed" ] && [ "${1:-}" = "--restart-if-changed" ]; then
  systemctl restart orderflow
  echo "app restarted with the new database password"
fi
