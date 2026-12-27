#!/usr/bin/env bash
# Upgrade the power controller and reminder schedule without starting either server.
set -euo pipefail
stack=${1:-orderflow}
if [[ $# -gt 0 ]]; then shift; fi
exec python3 "$(dirname "$0")/deploy-assessment.py" --stack "$stack" --automation "$@"
