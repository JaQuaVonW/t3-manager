#!/bin/bash
# Builds T3 Manager and T3 Graph into T3 Code. Quit T3 Code when asked; it reopens with both.
cd "$(dirname "$0")"
for p in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin"; do [ -x "$p/node" ] && export PATH="$p:$PATH"; done
if ! command -v node >/dev/null 2>&1; then
  echo "Adding the tools to T3 Code needs Node.js 18 or newer. Get it from https://nodejs.org and run this again."
  read -n 1 -s -r -p "Press any key to close."
  exit 1
fi
echo "Quit T3 Code (Cmd+Q). The tools go in as soon as it closes, then T3 Code reopens with Manager and Graph at the bottom of its sidebar."
node patch.mjs apply --wait --relaunch
read -n 1 -s -r -p "Press any key to close."
