#!/bin/bash
# Takes T3 Manager and T3 Graph out of T3 Code. Quit T3 Code when asked; it reopens without them.
cd "$(dirname "$0")"
for p in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin"; do [ -x "$p/node" ] && export PATH="$p:$PATH"; done
if ! command -v node >/dev/null 2>&1; then
  echo "This needs Node.js 18 or newer. Get it from https://nodejs.org and run this again."
  read -n 1 -s -r -p "Press any key to close."
  exit 1
fi
echo "Quit T3 Code (Cmd+Q). The original T3 Code goes back as soon as it closes, then it reopens."
node patch.mjs restore --wait --relaunch
read -n 1 -s -r -p "Press any key to close."
