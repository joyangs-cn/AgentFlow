#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${PLUGIN_ROOT}/dist"
VERSION="${VERSION:-0.2.30}"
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

if [[ -d "${PLUGIN_ROOT}/cmd/agent-flow-patch" ]]; then
  echo "  -> windows/amd64 patcher (-H=windowsgui) => dist/agent-flow-patch.exe"
  CGO_ENABLED=0 GOOS="windows" GOARCH="amd64" \
    go build -trimpath -ldflags="-s -w -H=windowsgui" -o "${DIST_DIR}/agent-flow-patch.exe" ./cmd/agent-flow-patch
fi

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
  for f in AgentFlow-macos.dmg AgentFlow-windows-amd64.exe agent-flow-linux-amd64 agent-flow-patch.exe; do
    if [[ -f "${DIST_DIR}/${f}" ]]; then
      cp "${DIST_DIR}/${f}" "${SERVER_DOWNLOADS_DIR}/${f}"
    fi
  done
  echo "Synced release deliverables into ${SERVER_DOWNLOADS_DIR}"
fi

RELEASE_CACHE_DIR="${PLUGIN_ROOT}/.release-cache"
if [[ -d "${PLUGIN_ROOT}/../progress-dashboard-server" ]] && [[ -d "${PLUGIN_ROOT}/cmd/agent-flow-patch" ]] && command -v node >/dev/null 2>&1; then
  PATCHES_DIR="${SERVER_DOWNLOADS_DIR}/patches"
  CHAIN_FILE="${PATCHES_DIR}/chain.json"
  mkdir -p "${PATCHES_DIR}"

  for spec in "windows-amd64:AgentFlow-windows-amd64.exe" "linux-amd64:agent-flow-linux-amd64"; do
    plat="${spec%%:*}"
    bin_name="${spec#*:}"
    new_bin="${DIST_DIR}/${bin_name}"
    [[ -f "${new_bin}" ]] || continue

    prev_ver="$(node -e '
      const fs = require("fs");
      const path = require("path");
      const [cacheDir, curVer, binName] = process.argv.slice(1);
      const parseVer = (v) => String(v || "").replace(/^v/i, "").split(/[-+]/)[0].split(".").map((s) => parseInt(s, 10) || 0);
      const cmpVer = (a, b) => {
        const pa = parseVer(a), pb = parseVer(b);
        const n = Math.max(pa.length, pb.length);
        for (let i = 0; i < n; i++) {
          const d = (pa[i] || 0) - (pb[i] || 0);
          if (d !== 0) return d;
        }
        return 0;
      };
      if (!fs.existsSync(cacheDir)) process.exit(0);
      const candidates = fs.readdirSync(cacheDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== curVer && fs.existsSync(path.join(cacheDir, d.name, binName)))
        .map((d) => d.name);
      const older = candidates.filter((v) => cmpVer(v, curVer) < 0).sort(cmpVer);
      const pool = older.length > 0 ? older : candidates.sort(cmpVer);
      if (pool.length > 0) process.stdout.write(pool[pool.length - 1]);
    ' "${RELEASE_CACHE_DIR}" "${VERSION}" "${bin_name}")"

    if [[ -n "${prev_ver}" ]]; then
      old_bin="${RELEASE_CACHE_DIR}/${prev_ver}/${bin_name}"
      if cmp -s "${old_bin}" "${new_bin}"; then
        echo "  -> skipping delta patch for unchanged ${bin_name} (${prev_ver} == ${VERSION})"
        continue
      fi
      patch_name="${plat}-${prev_ver}-to-${VERSION}.afpatch"
      patch_out="${PATCHES_DIR}/${patch_name}"
      echo "  -> generating delta patch ${patch_name} (${prev_ver} -> ${VERSION})..."
      if go run ./cmd/agent-flow-patch diff --old "${old_bin}" --new "${new_bin}" --out "${patch_out}"; then
        node -e '
          const fs = require("fs");
          const crypto = require("crypto");
          const [chainFile, plat, fromVer, toVer, oldBin, newBin, patchFile, patchName] = process.argv.slice(1);
          const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
          const fromSha = sha256(oldBin);
          const toSha = sha256(newBin);
          if (fromSha === toSha) {
            try { fs.unlinkSync(patchFile); } catch (_) {}
            process.exit(0);
          }
          const patchStat = fs.statSync(patchFile);
          const patchSha = sha256(patchFile);
          let doc = { schema_version: 1, patches: {} };
          if (fs.existsSync(chainFile)) {
            try {
              const parsed = JSON.parse(fs.readFileSync(chainFile, "utf8"));
              if (parsed && typeof parsed === "object") {
                doc.schema_version = parsed.schema_version || 1;
                if (parsed.patches && typeof parsed.patches === "object") doc.patches = parsed.patches;
              }
            } catch (_) {}
          }
          const list = Array.isArray(doc.patches[plat]) ? doc.patches[plat] : [];
          const filtered = list.filter((e) => e && e.filename !== patchName && !(e.from_version === fromVer && e.to_version === toVer));
          filtered.push({
            from_version: fromVer,
            to_version: toVer,
            from_sha256: fromSha,
            to_sha256: toSha,
            filename: patchName,
            size: patchStat.size,
            sha256: patchSha,
            format: "afd1",
            created_at: new Date().toISOString()
          });
          doc.patches[plat] = filtered;
          const tmpFile = `${chainFile}.tmp.${process.pid}`;
          fs.writeFileSync(tmpFile, JSON.stringify(doc, null, 2) + "\n", "utf8");
          fs.renameSync(tmpFile, chainFile);
        ' "${CHAIN_FILE}" "${plat}" "${prev_ver}" "${VERSION}" "${old_bin}" "${new_bin}" "${patch_out}" "${patch_name}"
      else
        echo "  -> warning: failed to generate delta patch ${patch_name}" >&2
        rm -f "${patch_out}"
      fi
    fi
  done
fi

mkdir -p "${RELEASE_CACHE_DIR}/${VERSION}"
for bin_name in AgentFlow-windows-amd64.exe agent-flow-linux-amd64; do
  if [[ -f "${DIST_DIR}/${bin_name}" ]]; then
    cp "${DIST_DIR}/${bin_name}" "${RELEASE_CACHE_DIR}/${VERSION}/${bin_name}"
  fi
done

echo "Build complete:"
ls -lh "${DIST_DIR}"
