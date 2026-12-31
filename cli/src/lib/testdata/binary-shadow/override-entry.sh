#!/bin/sh
exec node "${AGENTS_ENTRY:-$HOME/.local/lib/node_modules/@phnx-labs/agents-cli/dist/index.js}" "$@"
