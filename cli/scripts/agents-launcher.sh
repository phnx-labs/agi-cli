#!/bin/sh
f=$0
while [ -L "$f" ]; do
  l=$(readlink "$f")
  case $l in
    /*) f=$l ;;
    *) f=$(dirname "$f")/$l ;;
  esac
done
exec node --no-warnings=ExperimentalWarning "$(dirname "$f")/../index.js" "$@"
