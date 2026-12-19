#!/bin/bash
set -euo pipefail
mode=${1:?use candidate, preview or release}
out=${2:?give an empty output directory}
app="${CARGO_TARGET_DIR:-src-tauri/target}/release/bundle/macos/Weibo IM.app"
version=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$app/Contents/Info.plist")
arch=$(lipo -archs "$app/Contents/MacOS/weibo-im")
case "$arch" in
  arm64) node_arch=arm64; updater_arch=aarch64 ;;
  x86_64) node_arch=x64; updater_arch=x86_64 ;;
  *) echo "Unsupported desktop executable architecture: $arch" >&2; exit 1 ;;
esac
runtime="$app/Contents/Resources/runtime"
lipo "$runtime/node" -verify_arch "$arch"
node -e 'const fs = require("node:fs"); const [file, arch] = process.argv.slice(1);
  if (JSON.parse(fs.readFileSync(file)).platform !== "darwin-" + arch) throw Error("App and runtime architectures differ")' "$runtime/manifest.json" "$node_arch"
mkdir -p "$out"
out=$(cd "$out" && pwd)
[[ -z "$(ls -A "$out")" ]] || { echo "Output directory must be empty"; exit 1; }
case "$mode" in
  release|release-adhoc)
    : "${GITHUB_REPOSITORY:?}" "${RELEASE_TAG:?}"
    [[ "$RELEASE_TAG" == "v$version" ]]
    if [[ "$mode" == release ]]; then
      : "${APPLE_SIGNING_IDENTITY:?}" "${NOTARY_PROFILE:?}"
      codesign -dv --verbose=4 "$app" 2>&1 | grep -F "Authority=$APPLE_SIGNING_IDENTITY"
    fi
    ;;
  candidate|preview) ;;
  *) exit 2 ;;
esac
# Tauri rejects macOS executable paths with symlink components (including /var).
stage=$(cd "$(mktemp -d)" && pwd -P)
mount="$stage/mount"
mounted=false
cleanup() {
  if $mounted; then hdiutil detach "$mount" || hdiutil detach -force "$mount" || return 1; fi
  rm -rf "$stage"
}
trap cleanup EXIT
notarize() {
  xcrun notarytool submit "$1" --keychain-profile "$NOTARY_PROFILE" --wait --output-format json >"$stage/notary.json"
  node -e 'if (require(process.argv[1]).status !== "Accepted") process.exit(1)' "$stage/notary.json"
  xcrun stapler staple "$2"
  xcrun stapler validate "$2"
}
mkdir -p "$stage/image" "$mount"
ditto "$app" "$stage/image/Weibo IM.app"
candidate="$stage/image/Weibo IM.app"
dmg="$out/Weibo-IM-macOS-$arch.dmg"
if [[ "$mode" == release ]]; then
  ditto -c -k --keepParent "$candidate" "$stage/notary.zip"
  notarize "$stage/notary.zip" "$candidate"
fi
ln -s /Applications "$stage/image/Applications"
hdiutil create -quiet -volname "Weibo IM" -srcfolder "$stage/image" -ov -format UDZO "$dmg"
if [[ "$mode" == candidate ]]; then
  (cd "$out" && shasum -a 256 "./${dmg##*/}" > SHA256SUMS)
  exit 0
fi
if [[ "$mode" == release ]]; then
  codesign --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$dmg"
  notarize "$dmg" "$dmg"
fi
hdiutil verify "$dmg" >/dev/null
hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$dmg" >/dev/null
mounted=true
codesign --verify --deep --strict "$mount/Weibo IM.app"
[[ $(readlink "$mount/Applications") == /Applications ]]
if [[ "$mode" == release ]]; then
  spctl --assess --type execute "$mount/Weibo IM.app"
  xcrun stapler validate "$mount/Weibo IM.app"
fi
if [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]; then
  # An ephemeral macOS runner can start the exact mounted application on its production port.
  curl -fsS --max-time 1 http://127.0.0.1:43183/api/desktop/health >/dev/null 2>&1 && exit 1
  "$mount/Weibo IM.app/Contents/MacOS/weibo-im" &
  app_pid=$!
  ready=false
  for ((attempt=0; attempt<45; attempt++)); do
    kill -0 "$app_pid" || break
    if curl -fsS --max-time 1 http://127.0.0.1:43183/api/desktop/health >"$stage/health" 2>/dev/null; then
      ready=true
      break
    fi
    sleep 1
  done
  kill "$app_pid" 2>/dev/null || true
  wait "$app_pid" || true
  $ready
  node -e 'const fs=require("fs"),h=JSON.parse(fs.readFileSync(process.argv[1])),m=require(process.argv[2]); if(h.buildId!==m.buildId || h.revision!==m.revision) process.exit(1)' "$stage/health" "$mount/Weibo IM.app/Contents/Resources/runtime/manifest.json"
fi
DESKTOP_RUNTIME_DIR="$mount/Weibo IM.app/Contents/Resources/runtime" pnpm test:desktop
(cd "$out" && shasum -a 256 ./* > SHA256SUMS)
