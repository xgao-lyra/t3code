#!/bin/zsh -f
set -eu
umask 077
cd "${0:A:h}"
if [[ ! -x .harbor-tools/node/bin/node || ! -f apps/server/dist/client/index.html ]]; then
  echo "Run ./harbor/build in this folder first."
  exit 1
fi
exec .harbor-tools/node/bin/node harbor/launch.mjs "$@"
