#!/usr/bin/env bash
set -euo pipefail

[[ "$(uname -sm)" == "Linux aarch64" ]] || { echo "Use a Linux ARM64 runner" >&2; exit 1; }
cd .layers/aot
# Bun requires the exact runtime that compiled the program.
install -m 755 "$(command -v bun)" bun
printf '%s\n' '#!/bin/sh' 'exec /opt/bun --aot-program-file "$LAMBDA_TASK_ROOT/handler.aot"' > bootstrap
chmod 755 bootstrap
zip -q -j layer.zip bootstrap bun
zip -q -j webhook.zip handler.aot
zip -q -j standalone.zip standalone/bootstrap
wc -c bun handler.aot layer.zip webhook.zip standalone/bootstrap standalone.zip
test $(($(stat -c %s bun) + $(stat -c %s handler.aot) + $(stat -c %s bootstrap))) -lt 262144000
