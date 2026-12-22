#!/bin/sh
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null; then echo "Node.js is not installed. Get the LTS version from https://nodejs.org and run this file again."; exit 1; fi
(sleep 1; open http://localhost:3000) &
node server/index.js
