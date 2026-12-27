#!/usr/bin/env bash
# Verify that a worker package directory packs its binary with the owner
# execute bit set. Used before `npm publish` in release.yml/publish-worker.yml.
#
#   scripts/verify-worker-package.sh <package-dir>
set -euo pipefail

DIR="${1:-}"
if [ -z "$DIR" ] || [ ! -f "$DIR/package.json" ]; then
	echo "verify-worker-package: pass a worker package directory containing package.json" >&2
	exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

(cd "$DIR" && npm pack --silent --pack-destination "$TMP" >/dev/null)
TARBALL="$(find "$TMP" -maxdepth 1 -name '*.tgz' | head -n 1)"
if [ -z "$TARBALL" ]; then
	echo "verify-worker-package: npm pack produced no tarball for $DIR" >&2
	exit 1
fi

LISTING="$(tar -tvzf "$TARBALL")"
MODE="$(printf '%s\n' "$LISTING" | awk '$NF ~ /^package\/gigaam-worker(\.exe)?$/ { print $1; exit }')"
if [ -z "$MODE" ]; then
	echo "verify-worker-package: worker binary missing from $TARBALL" >&2
	echo "$LISTING" >&2
	exit 1
fi

case "$MODE" in
	-??x*)
		echo "verified executable worker binary in $(basename "$TARBALL")"
		;;
	*)
		echo "verify-worker-package: worker binary is not executable ($MODE) in $TARBALL" >&2
		echo "$LISTING" >&2
		exit 1
		;;
esac
