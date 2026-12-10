#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGINS_DIR="$HOME/.gemini/config/plugins"
TARGET_LINK="$PLUGINS_DIR/agy-usage-gauge"

cd "$REPO_ROOT"
npm run build

mkdir -p "$PLUGINS_DIR"
ln -sfn "$REPO_ROOT" "$TARGET_LINK"

echo "Installed agy-usage-gauge plugin: $TARGET_LINK -> $REPO_ROOT"
