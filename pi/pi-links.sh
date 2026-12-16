#!/bin/bash
# Links the image's pi extension in /usr/local/share/cyac/pi into ~/.pi/agent,
# so it follows the image although the home is a volume, and seeds
# ~/.pi/agent/endpoints.json if missing. The image runs it for its home; run
# it in a home from an older image to update links and remove a stale
# endpoint-presets.json symlink. A file in the way is kept as <name>.bak (pi
# loads only .ts and .js extensions); an older .bak is kept as .bak.~N~.
set -eu

share=/usr/local/share/cyac/pi
agent="$HOME/.pi/agent"

dst="$agent/extensions/pi-endpoints.ts"
mkdir -p "$(dirname "$dst")"
if [ -e "$dst" ] && [ ! -L "$dst" ]; then
	mv --backup=numbered "$dst" "$dst.bak"
	echo "kept $dst as $dst.bak"
fi
ln -sfn "$share/extensions/pi-endpoints.ts" "$dst"
echo "$dst -> $share/extensions/pi-endpoints.ts"

if [ -L "$agent/endpoint-presets.json" ]; then
	rm "$agent/endpoint-presets.json"
	echo "removed stale symlink $agent/endpoint-presets.json"
fi

if [ ! -e "$agent/endpoints.json" ] && [ ! -L "$agent/endpoints.json" ]; then
	cp "$share/endpoints.json" "$agent/endpoints.json"
	echo "copied $share/endpoints.json to $agent/endpoints.json"
fi
