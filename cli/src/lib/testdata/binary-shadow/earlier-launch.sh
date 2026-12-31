#!/bin/sh
node "/opt/other/dist/index.js" "$@"
exec node "$HOME/.local/lib/node_modules/@phnx-labs/agents-cli/dist/index.js" "$@"
