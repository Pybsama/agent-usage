#!/usr/bin/env bash
set -euo pipefail
source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$source_dir/build"
MACOSX_DEPLOYMENT_TARGET=12.0 xcrun swiftc -swift-version 5 -framework AppKit -framework WebKit \
  "$source_dir/UsagePanel.swift" -o "$source_dir/build/UsagePanel"
"$source_dir/build/UsagePanel" --self-test
plutil -lint "$source_dir/Info.plist"
bundle="$source_dir/build/Claude Codex Usage.app"
mkdir -p "$bundle/Contents/MacOS"
install -m 755 "$source_dir/build/UsagePanel" "$bundle/Contents/MacOS/UsagePanel"
install -m 644 "$source_dir/Info.plist" "$bundle/Contents/Info.plist"
codesign --force --sign - "$bundle"
echo "Built: $bundle"
