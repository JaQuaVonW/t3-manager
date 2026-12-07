#!/bin/bash
# Builds T3 Graph into T3 Code. Quit T3 Code when asked; it reopens with the Graph button.
cd "$(dirname "$0")"
for p in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin"; do [ -x "$p/node" ] && export PATH="$p:$PATH"; done
if ! command -v node >/dev/null 2>&1; then
  echo "T3 Graph needs Node.js 18 or newer. Get it from https://nodejs.org and run this again."
  read -n 1 -s -r -p "Press any key to close."
  exit 1
fi
echo "Quit T3 Code (Cmd+Q). T3 Graph is built in as soon as it closes, then T3 Code reopens."
node patch.mjs apply --wait --relaunch
read -n 1 -s -r -p "Press any key to close."
