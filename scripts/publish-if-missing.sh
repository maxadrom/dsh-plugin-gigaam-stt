#!/usr/bin/env bash
# Publish a staged package directory to npm unless that exact version is
# already in the registry: re-running a partially failed release then skips
# published packages (with a log note) instead of failing on them.
#
#   bash scripts/publish-if-missing.sh <package-dir>
#
# Requires NODE_AUTH_TOKEN in the environment (set by the workflow).
set -euo pipefail

dir="${1:?usage: publish-if-missing.sh <package-dir>}"
name="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).name" "$dir/package.json")"
version="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).version" "$dir/package.json")"

if npm view "$name@$version" version >/dev/null 2>&1; then
  echo "publish-if-missing: $name@$version уже в реестре — пропускаю"
  exit 0
fi

echo "publish-if-missing: публикую $name@$version"
(cd "$dir" && npm publish --access public)
