#!/bin/sh
[ -x "$HOME/.npm-global/lib/node_modules/@phnx-labs/agents-cli/dist/index.js" ] && exec node "$HOME/.npm-global/lib/node_modules/@phnx-labs/agents-cli/dist/index.js" "$@"
exec node "$HOME/.local/lib/node_modules/@phnx-labs/agents-cli/dist/index.js" "$@"
