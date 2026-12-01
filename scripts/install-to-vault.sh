#!/bin/bash
# Build the plugin and install it to one or more local Obsidian vaults for testing.
# Configure vaultPaths (array) or vaultPath (string) in install.json (see install.json.example).
# Each vault folder must exist; the .obsidian/plugins tree is created if missing.
# data.json (plugin settings) is preserved across reinstalls.

set -euo pipefail

die() { echo "install-to-vault: $*" >&2; exit 1; }

command -v jq >/dev/null || die "jq not found"

cd "$(dirname "$0")/.."

[ -f install.json ] || die "install.json not found"

VAULTS=()
while IFS= read -r line; do
	[ -n "$line" ] && VAULTS+=("$line")
done < <(jq -r 'env.HOME as $h | (.vaultPaths // (if .vaultPath then [.vaultPath] else [] end))[] | gsub("^~"; $h)' install.json)

[ "${#VAULTS[@]}" -gt 0 ] || die "vaultPaths (or vaultPath) missing in install.json"

for VAULT in "${VAULTS[@]}"; do
	[ -d "$VAULT" ] || die "vault folder does not exist: $VAULT"
done

npm run build

for f in manifest.json main.js styles.css; do
	[ -f "dist/$f" ] || die "build did not produce dist/$f"
done

ID=$(jq -r '.id // ""' dist/manifest.json)
[ -n "$ID" ] || die "id missing in dist/manifest.json"

TIMEOUT=(); command -v timeout >/dev/null && TIMEOUT=(timeout 20)

for VAULT in "${VAULTS[@]}"; do
	DEST="$VAULT/.obsidian/plugins/$ID"
	mkdir -p "$DEST"
	find "$DEST" -mindepth 1 -maxdepth 1 ! -name data.json -exec rm -rf {} +
	cp -R dist/. "$DEST/"

	echo "Installed to $DEST"

	# Reinstalling deletes the schemas folder the running plugin points at, so reload it if Obsidian is running
	# with this vault open. Best effort: without the obsidian CLI, or with the vault closed, reload it by hand.
	if command -v obsidian >/dev/null; then
		if ${TIMEOUT[@]+"${TIMEOUT[@]}"} obsidian vault="$(basename "$VAULT")" plugin:reload id="$ID" >/dev/null 2>&1; then
			echo "Reloaded $ID in Obsidian ($(basename "$VAULT"))"
		else
			echo "Could not reload $ID in $(basename "$VAULT"): reload the plugin in Obsidian (the vault must be open)"
		fi
	else
		echo "obsidian CLI not found: reload $ID in Obsidian"
	fi
done
