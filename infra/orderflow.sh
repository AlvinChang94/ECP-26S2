#!/usr/bin/env bash
# Convenience entry point on workstations with uv. The Python tools also work independently.
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_PROFILE=${AWS_PROFILE:-orderflow-team}
export AWS_REGION=ap-southeast-1 AWS_DEFAULT_REGION=ap-southeast-1 AWS_EC2_METADATA_DISABLED=true
stack=${STACK_NAME:-orderflow}
run_tool() {
  uv run --with boto3 --with awscli --with pyyaml python "$@"
}
require_tunnel_plugin() {
  if command -v session-manager-plugin >/dev/null; then return; fi
  # Optional local copy extracted from the notarized Apple Silicon AWS package for this rehearsal.
  local bin="$PWD/storage/identity-test/ssm/package/Payload/usr/local/sessionmanagerplugin/bin"
  if [[ -x "$bin/session-manager-plugin" ]] && [[ $(shasum -a 256 "$bin/session-manager-plugin" | cut -d ' ' -f 1) == 08c60df7a425a74eb119153700d84e0c4296651dc944f126dd09b72ef60d07f1 ]]; then
    export PATH="$PATH:$bin"
    return
  fi
  echo "Install the AWS Session Manager plugin before opening a tunnel." >&2
  exit 1
}
case "${1:-status}" in
  start)
    require_tunnel_plugin
    run_tool infra/deploy-assessment.py --stack "$stack" --session "${2:-45}"
    run_tool infra/session.py --stack "$stack" tunnel
    ;;
  tunnel)
    require_tunnel_plugin
    run_tool infra/session.py --stack "$stack" tunnel
    ;;
  cleanup)
    if [[ $# -gt 2 ]]; then echo "Usage: $0 cleanup [--dry-run]" >&2; exit 2; fi
    case "${2:-}" in
      --dry-run) mode=preview ;;
      "") mode=apply ;;
      *) echo "Usage: $0 cleanup [--dry-run]" >&2; exit 2 ;;
    esac
    run_tool infra/publish.py --stack "$stack" --cleanup "$mode"
    ;;
  recovery) shift; run_tool infra/recovery.py --stack "$stack" "$@" ;;
  rollback) run_tool infra/publish.py --stack "$stack" --rollback ;;
  verify) shift; run_tool infra/verify_assessment.py --stack "$stack" "$@" ;;
  cost) run_tool infra/cost.py --stack "$stack" ;;
  quota) run_tool infra/publish.py --check-bedrock ;;
  status|stop) run_tool infra/session.py --stack "$stack" "${1:-status}" ;;
  staff) shift; run_tool infra/staff.py --stack "$stack" "$@" ;;
  *) echo "Usage: $0 start [minutes] | status | verify [--controls-only] | cost | quota | tunnel | cleanup [--dry-run] | recovery [--measure | --rehearse CURRENT PREVIOUS] | rollback | stop | staff <action> <staff ID>" >&2; exit 2 ;;
esac
