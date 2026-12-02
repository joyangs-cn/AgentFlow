#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${PLUGIN_ROOT}/dist"
VERSION="${VERSION:-0.1.0}"
LDFLAGS="-s -w -X main.Version=${VERSION}"

mkdir -p "${DIST_DIR}"

cd "${PLUGIN_ROOT}"

targets=(
  "darwin/arm64/agent-reporter-darwin-arm64"
  "darwin/amd64/agent-reporter-darwin-amd64"
  "linux/amd64/agent-reporter-linux-amd64"
  "windows/amd64/agent-reporter-windows-amd64.exe"
)

echo "Building agent-reporter v${VERSION} into ${DIST_DIR}..."

for entry in "${targets[@]}"; do
  IFS="/" read -r goos goarch outname <<< "${entry}"
  echo "  -> ${goos}/${goarch} => dist/${outname}"
  CGO_ENABLED=0 GOOS="${goos}" GOARCH="${goarch}" \
    go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/${outname}" ./cmd/agent-reporter
done

echo "  -> host ($(go env GOOS)/$(go env GOARCH)) => dist/agent-reporter"
CGO_ENABLED=0 go build -trimpath -ldflags="${LDFLAGS}" -o "${DIST_DIR}/agent-reporter" ./cmd/agent-reporter

echo "Build complete:"
ls -lh "${DIST_DIR}"
