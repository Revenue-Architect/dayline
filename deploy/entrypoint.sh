#!/bin/sh
# Dayline container entrypoint, for running beside Talon (docker-compose.yml, deploy/selfhost):
# - Talon runs Dayline's MCP shim in its own container, so the shim is copied onto the shared Talon
#   volume, where Talon finds it at /data/dayline-mcp.mjs. It is one dependency-free file.
# - Talon's bridge serves TLS with its own self-signed certificate (for 127.0.0.1, which Dayline shares
#   through the shared network namespace). Node trusts it through NODE_EXTRA_CA_CERTS, read at start,
#   so on a first boot this waits for Talon to create it.
set -eu
if [ -n "${DAYLINE_TALON_DATA:-}" ] && [ -d "$DAYLINE_TALON_DATA" ]; then
  cp /app/packages/mcp-stdio/bin.mjs "$DAYLINE_TALON_DATA/dayline-mcp.mjs" 2>/dev/null \
    || echo "[entrypoint] could not copy the MCP shim to $DAYLINE_TALON_DATA (check the volume's owner)" >&2
  cert="$DAYLINE_TALON_DATA/.talon/keys/bridge-cert.pem"
  found="$DAYLINE_TALON_DATA/.talon/native-bridge.json"
  i=0
  while { [ ! -r "$cert" ] || [ ! -r "$found" ]; } && [ $i -lt 90 ]; do sleep 1; i=$((i + 1)); done
  if [ -r "$cert" ]; then export NODE_EXTRA_CA_CERTS="$cert"
  else echo "[entrypoint] Talon's bridge certificate is not there yet; Dayline starts without the runtime" >&2; fi
fi
exec "$@"
