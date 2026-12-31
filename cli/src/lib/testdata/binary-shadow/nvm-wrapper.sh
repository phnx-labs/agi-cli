#!/usr/bin/env bash
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm use --delete-prefix 22 --silent >/dev/null 2>&1
exec node --no-warnings=ExperimentalWarning "$HOME/.local/lib/node_modules/@phnx-labs/agents-cli/dist/index.js" "$@"
