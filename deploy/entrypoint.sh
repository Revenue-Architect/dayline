#!/bin/sh
# Dayline container entrypoint, for running beside Talon (docker-compose.yml, deploy/selfhost):
# - Talon runs Dayline's MCP shim in its own container, so the shim is copied onto the shared Talon
#   volume, where Talon finds it at /data/dayline/dayline-mcp.mjs. It is one dependency-free file, in a folder of
#   its own: Talon's backups take the whole folder a plugin runs from, and in /data that was Talon's data with every
#   earlier backup in it, so each backup was twice the one before.
# - Talon's bridge serves TLS with its own self-signed certificate; Dayline pins it from the same volume
#   whenever it reads Talon's discovery file (talon adapter), so nothing here waits for Talon.
set -eu
if [ -n "${DAYLINE_TALON_DATA:-}" ] && [ -d "$DAYLINE_TALON_DATA" ]; then
  { mkdir -p "$DAYLINE_TALON_DATA/dayline" && cp /app/packages/mcp-stdio/bin.mjs "$DAYLINE_TALON_DATA/dayline/dayline-mcp.mjs"; } 2>/dev/null \
    || echo "[entrypoint] could not copy the MCP shim to $DAYLINE_TALON_DATA (check the volume's owner)" >&2
fi
exec "$@"
