#!/bin/bash
# Removes T3 Graph from T3 Code and puts the original back. Quit T3 Code when asked.
cd "$(dirname "$0")"
for p in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin"; do [ -x "$p/node" ] && export PATH="$p:$PATH"; done
echo "Quit T3 Code (Cmd+Q). The original is put back as soon as it closes, then T3 Code reopens."
node patch.mjs restore --wait --relaunch
read -n 1 -s -r -p "Press any key to close."
