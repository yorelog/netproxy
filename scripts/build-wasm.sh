#!/usr/bin/env bash
# Build the Rust core to WebAssembly and copy it into the Chrome extension.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="wasm32-unknown-unknown"

if ! rustup target list --installed | grep -qx "$TARGET"; then
  echo "Installing Rust target $TARGET..."
  rustup target add "$TARGET"
fi

cargo build --release --target "$TARGET" --manifest-path "$ROOT/wasm-core/Cargo.toml"

mkdir -p "$ROOT/extension/wasm"
cp "$ROOT/wasm-core/target/$TARGET/release/netproxy.wasm" \
   "$ROOT/extension/wasm/netproxy.wasm"
chmod 644 "$ROOT/extension/wasm/netproxy.wasm"

SIZE="$(du -h "$ROOT/extension/wasm/netproxy.wasm" | cut -f1)"
echo "Built extension/wasm/netproxy.wasm ($SIZE)"
