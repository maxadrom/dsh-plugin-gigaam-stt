#!/usr/bin/env bash
# Build the Rust GigaAM worker (wavo + GGUF).
#
#   ./scripts/build-rust-worker.sh                 # build only
#   GIGAAM_INSTALL_BIN="$HOME/.dsh/speech-to-text/gigaam/bin/gigaam-worker" \
#     ./scripts/build-rust-worker.sh               # build and install
#
# The toolchain may live anywhere; this script uses, in order: $CARGO,
# $CARGO_HOME/bin/cargo, the workspace-local .toolchains/cargo/bin/cargo,
# and finally cargo from PATH.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKSPACE="$(cd "$HERE/.." && pwd)"

if [ -z "${RUSTUP_HOME:-}" ] && [ -d "$WORKSPACE/.toolchains/rustup" ]; then
	export RUSTUP_HOME="$WORKSPACE/.toolchains/rustup"
fi
if [ -z "${CARGO_HOME:-}" ] && [ -d "$WORKSPACE/.toolchains/cargo" ]; then
	export CARGO_HOME="$WORKSPACE/.toolchains/cargo"
fi

CARGO="${CARGO:-}"
if [ -z "$CARGO" ]; then
	if [ -n "${CARGO_HOME:-}" ] && [ -x "$CARGO_HOME/bin/cargo" ]; then
		CARGO="$CARGO_HOME/bin/cargo"
	elif command -v cargo >/dev/null 2>&1; then
		CARGO="$(command -v cargo)"
	else
		echo "cargo не найден: поставьте Rust (rustup) или задайте CARGO" >&2
		exit 1
	fi
fi

"$CARGO" build --release --manifest-path "$HERE/rust/Cargo.toml" "$@"
BIN="$HERE/rust/target/release/gigaam-worker"
echo "built: $BIN"

if [ -n "${GIGAAM_INSTALL_BIN:-}" ]; then
	mkdir -p "$(dirname "$GIGAAM_INSTALL_BIN")"
	cp "$BIN" "$GIGAAM_INSTALL_BIN"
	chmod 755 "$GIGAAM_INSTALL_BIN"
	echo "installed: $GIGAAM_INSTALL_BIN"
fi
