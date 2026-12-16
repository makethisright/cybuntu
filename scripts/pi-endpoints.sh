#!/bin/sh
# cyac-pi-endpoints.service: writes the credential pi-endpoints to ubuntu's
# ~/.pi/agent/endpoints.json when its contents change.
set -eu
cred=/run/cyac/credentials/pi-endpoints
# As ubuntu, so the home's files stay ubuntu's and a link there can't point
# root's writes elsewhere. The credential comes on stdin: ubuntu can't read it.
runuser -u ubuntu -- sh -eu -c '
	umask 077
	dir=~/.pi/agent
	dst="$dir/endpoints.json"
	mkdir -p "$dir"
	tmp="$(mktemp "$dir/.endpoints.json.XXXXXX")"
	trap '\''rm -f "$tmp"'\'' EXIT
	cat >"$tmp"
	if ! jq -e '\''type == "object"'\'' "$tmp" >/dev/null; then
		echo "pi-endpoints credential is not a JSON object" >&2
		exit 1
	fi
	if [ -f "$dst" ] && [ ! -L "$dst" ] && cmp -s "$tmp" "$dst"; then
		exit 0
	fi
	mv -f "$tmp" "$dst"
	echo "updated $dst"
' <"$cred"
