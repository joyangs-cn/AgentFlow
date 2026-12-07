#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${PLUGIN_ROOT}/dist"
APP_DIR="${DIST_DIR}/AgentReporter.app"
CONTENTS_DIR="${APP_DIR}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"
DMG_PATH="${DIST_DIR}/AgentReporter-macos.dmg"
DMG_STAGE=""

cleanup() {
  if [[ -n "${DMG_STAGE}" && -d "${DMG_STAGE}" ]]; then
    rm -rf "${DMG_STAGE}"
  fi
}
trap cleanup EXIT

mkdir -p "${DIST_DIR}"

if [[ ! -f "${DIST_DIR}/agent-reporter" && ! ( -f "${DIST_DIR}/agent-reporter-darwin-arm64" && -f "${DIST_DIR}/agent-reporter-darwin-amd64" ) ]]; then
  echo "Building host agent-reporter binary into ${DIST_DIR}/agent-reporter..."
  (cd "${PLUGIN_ROOT}" && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "${DIST_DIR}/agent-reporter" ./cmd/agent-reporter)
fi

rm -rf "${APP_DIR}" "${DMG_PATH}" "${DIST_DIR}/AgentReporter-macos.zip"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

if [[ ! -f "${SCRIPT_DIR}/AppIcon.icns" ]]; then
  echo "Generating AppIcon.icns via generate-icons.swift..."
  swift "${SCRIPT_DIR}/generate-icons.swift"
fi

echo "Compiling universal AgentReporterTray.swift (arm64 + x86_64)..."
swiftc -O -target arm64-apple-macos12.0 -framework Cocoa -framework WebKit \
  -o "${DIST_DIR}/AgentReporter-arm64" \
  "${SCRIPT_DIR}/AgentReporterTray.swift"
swiftc -O -target x86_64-apple-macos12.0 -framework Cocoa -framework WebKit \
  -o "${DIST_DIR}/AgentReporter-x86_64" \
  "${SCRIPT_DIR}/AgentReporterTray.swift"
lipo -create "${DIST_DIR}/AgentReporter-arm64" "${DIST_DIR}/AgentReporter-x86_64" \
  -output "${MACOS_DIR}/AgentReporter"
rm -f "${DIST_DIR}/AgentReporter-arm64" "${DIST_DIR}/AgentReporter-x86_64"

cp "${SCRIPT_DIR}/Info.plist" "${CONTENTS_DIR}/Info.plist"
cp "${SCRIPT_DIR}/AppIcon.icns" "${RESOURCES_DIR}/AppIcon.icns"
if [[ -f "${DIST_DIR}/agent-reporter-darwin-arm64" && -f "${DIST_DIR}/agent-reporter-darwin-amd64" ]]; then
  echo "Creating universal agent-reporter binary (arm64 + x86_64)..."
  lipo -create "${DIST_DIR}/agent-reporter-darwin-arm64" "${DIST_DIR}/agent-reporter-darwin-amd64" \
    -output "${MACOS_DIR}/agent-reporter"
else
  cp "${DIST_DIR}/agent-reporter" "${MACOS_DIR}/agent-reporter"
fi
chmod +x "${MACOS_DIR}/AgentReporter" "${MACOS_DIR}/agent-reporter"

echo "Ad-hoc signing ${APP_DIR}..."
codesign --force --deep --sign - "${APP_DIR}"
touch "${APP_DIR}"

echo "Creating ${DMG_PATH}..."
DMG_STAGE="$(mktemp -d "${DIST_DIR}/dmg-stage.XXXXXX")"
cp -R "${APP_DIR}" "${DMG_STAGE}/AgentReporter.app"
ln -s /Applications "${DMG_STAGE}/Applications"
hdiutil create -volname "AgentReporter" -srcfolder "${DMG_STAGE}" -ov -format UDZO "${DMG_PATH}"

echo "Built macOS app bundle:"
ls -lh "${APP_DIR}" "${DMG_PATH}"
