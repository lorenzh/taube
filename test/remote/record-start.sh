#!/bin/bash
set -euo pipefail

case "$1" in
  sessions) operation="sessions-${2}" ;;
  *) operation="$1" ;;
esac
# Keep the connection tuple for equality checks. Never record prompts or environment.
printf '%s %s\n' "$operation" "$SSH_CONNECTION" >>/run/channel-starts
if [[ $operation == hold-channel ]]; then
  echo ready
  exec cat
fi
exec taube "$@"
