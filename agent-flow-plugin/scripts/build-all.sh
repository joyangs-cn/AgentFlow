#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${PLUGIN_ROOT}/dist"
VERSION="${VERSION:-0.2.21}"
LDFLAGS="-s -w -X main.Version=${VERSION} -X modelreporter/agent-flow/internal/gui.AppVersion=${VERSION}"

rm -rf "${DIST_DIR}"/*
mkdir -p "${DIST_DIR}"

cd "${PLUGIN_ROOT}"

echo "Building agent-flow v${VERSION} into ${DIST_DIR}..."

echo "  -> linux/amd64 => dist/agent-flow-linux-amd64"
CGO_ENABLED=0 GOOS="linux" GOARCH="amd64" \
  go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-flow-linux-amd64" ./cmd/agent-flow

echo "  -> windows/amd64 (Single Desktop Client -H=windowsgui) => dist/AgentFlow-windows-amd64.exe"
CGO_ENABLED=0 GOOS="windows" GOARCH="amd64" \
  go build -trimpath -ldflags="${LDFLAGS} -H=windowsgui" -o "${DIST_DIR}/AgentFlow-windows-amd64.exe" ./cmd/agent-flow-gui

if [[ "$(uname -s)" == "Darwin" ]] && command -v swiftc >/dev/null 2>&1; then
  echo "  -> darwin/arm64 (temp) => dist/agent-flow-darwin-arm64"
  CGO_ENABLED=0 GOOS="darwin" GOARCH="arm64" \
    go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-flow-darwin-arm64" ./cmd/agent-flow

  echo "  -> darwin/amd64 (temp) => dist/agent-flow-darwin-amd64"
  CGO_ENABLED=0 GOOS="darwin" GOARCH="amd64" \
    go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-flow-darwin-amd64" ./cmd/agent-flow

  echo "Building macOS menu bar bundle AgentFlow.app & DMG..."
  "${PLUGIN_ROOT}/macos/build-macos-app.sh"

  cp "${DIST_DIR}/AgentFlow.app/Contents/MacOS/agent-flow" "${DIST_DIR}/agent-flow"
  chmod +x "${DIST_DIR}/agent-flow"
  rm -f "${DIST_DIR}/agent-flow-darwin-arm64" "${DIST_DIR}/agent-flow-darwin-amd64" "${DIST_DIR}/AgentFlow-macos.zip"
else
  echo "  -> host ($(go env GOOS)/$(go env GOARCH)) => dist/agent-flow"
  CGO_ENABLED=0 go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-flow" ./cmd/agent-flow
fi

SERVER_DOWNLOADS_DIR="${PLUGIN_ROOT}/../progress-dashboard-server/downloads"
if [[ -d "${PLUGIN_ROOT}/../progress-dashboard-server" ]]; then
  mkdir -p "${SERVER_DOWNLOADS_DIR}"
  for f in AgentFlow-macos.dmg AgentFlow-windows-amd64.exe agent-flow-linux-amd64; do
    if [[ -f "${DIST_DIR}/${f}" ]]; then
      cp "${DIST_DIR}/${f}" "${SERVER_DOWNLOADS_DIR}/${f}"
    fi
  done
  echo "Synced release deliverables into ${SERVER_DOWNLOADS_DIR}"
fi

echo "Build complete:"
ls -lh "${DIST_DIR}"
