#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${PLUGIN_ROOT}/dist"
VERSION="${VERSION:-0.2.11}"
LDFLAGS="-s -w -X main.Version=${VERSION}"

rm -rf "${DIST_DIR}"/*
mkdir -p "${DIST_DIR}"

cd "${PLUGIN_ROOT}"

echo "Building agent-reporter v${VERSION} into ${DIST_DIR}..."

echo "  -> linux/amd64 => dist/agent-reporter-linux-amd64"
CGO_ENABLED=0 GOOS="linux" GOARCH="amd64" \
  go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-reporter-linux-amd64" ./cmd/agent-reporter

echo "  -> windows/amd64 (Single Desktop Client -H=windowsgui) => dist/AgentReporter-windows-amd64.exe"
CGO_ENABLED=0 GOOS="windows" GOARCH="amd64" \
  go build -trimpath -ldflags="${LDFLAGS} -H=windowsgui" -o "${DIST_DIR}/AgentReporter-windows-amd64.exe" ./cmd/agent-reporter-gui

if [[ "$(uname -s)" == "Darwin" ]] && command -v swiftc >/dev/null 2>&1; then
  echo "  -> darwin/arm64 (temp) => dist/agent-reporter-darwin-arm64"
  CGO_ENABLED=0 GOOS="darwin" GOARCH="arm64" \
    go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-reporter-darwin-arm64" ./cmd/agent-reporter

  echo "  -> darwin/amd64 (temp) => dist/agent-reporter-darwin-amd64"
  CGO_ENABLED=0 GOOS="darwin" GOARCH="amd64" \
    go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-reporter-darwin-amd64" ./cmd/agent-reporter

  echo "Building macOS menu bar bundle AgentReporter.app & DMG..."
  "${PLUGIN_ROOT}/macos/build-macos-app.sh"

  cp "${DIST_DIR}/AgentReporter.app/Contents/MacOS/agent-reporter" "${DIST_DIR}/agent-reporter"
  chmod +x "${DIST_DIR}/agent-reporter"
  rm -f "${DIST_DIR}/agent-reporter-darwin-arm64" "${DIST_DIR}/agent-reporter-darwin-amd64" "${DIST_DIR}/AgentReporter-macos.zip"
else
  echo "  -> host ($(go env GOOS)/$(go env GOARCH)) => dist/agent-reporter"
  CGO_ENABLED=0 go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-reporter" ./cmd/agent-reporter
fi

SERVER_DOWNLOADS_DIR="${PLUGIN_ROOT}/../progress-dashboard-server/downloads"
if [[ -d "${PLUGIN_ROOT}/../progress-dashboard-server" ]]; then
  mkdir -p "${SERVER_DOWNLOADS_DIR}"
  for f in AgentReporter-macos.dmg AgentReporter-windows-amd64.exe agent-reporter-linux-amd64; do
    if [[ -f "${DIST_DIR}/${f}" ]]; then
      cp "${DIST_DIR}/${f}" "${SERVER_DOWNLOADS_DIR}/${f}"
    fi
  done
  echo "Synced release deliverables into ${SERVER_DOWNLOADS_DIR}"
fi

echo "Build complete:"
ls -lh "${DIST_DIR}"
