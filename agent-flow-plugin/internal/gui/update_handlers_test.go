package gui

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/updater"
)

func TestPingStatusVersionAndProbeLocalDaemon(t *testing.T) {
	homeDir := t.TempDir()
	userHome := t.TempDir()
	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.version = "0.2.13"

	// 1. /api/local/ping returns version
	pingResp := doLocalRequest(t, ts, http.MethodGet, "/api/local/ping", nil)
	defer pingResp.Body.Close()
	if pingResp.StatusCode != http.StatusOK {
		t.Fatalf("ping status=%d", pingResp.StatusCode)
	}
	var pingBody struct {
		OK      bool   `json:"ok"`
		Version string `json:"version"`
	}
	if err := json.NewDecoder(pingResp.Body).Decode(&pingBody); err != nil {
		t.Fatal(err)
	}
	if !pingBody.OK || pingBody.Version != "0.2.13" {
		t.Fatalf("unexpected ping body: %+v", pingBody)
	}

	// 2. probeLocalDaemon parses version cleanly
	alive, ver := probeLocalDaemon(ts.URL, "test-local-token-abc123")
	if !alive || ver != "0.2.13" {
		t.Fatalf("probeLocalDaemon = (%v, %q), want (true, 0.2.13)", alive, ver)
	}

	// 3. /api/local/status returns version and arch
	stResp := doLocalRequest(t, ts, http.MethodGet, "/api/local/status", nil)
	defer stResp.Body.Close()
	var stBody map[string]any
	if err := json.NewDecoder(stResp.Body).Decode(&stBody); err != nil {
		t.Fatal(err)
	}
	if stBody["version"] != "0.2.13" {
		t.Fatalf("status version = %v, want 0.2.13", stBody["version"])
	}
	if stBody["arch"] == "" || stBody["arch"] == nil {
		t.Fatalf("status missing arch: %v", stBody)
	}
}

func TestUpdateCheckEndpoint(t *testing.T) {
	remoteVer := "0.2.14"
	mockServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/downloads/manifest.json" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version": remoteVer,
			"binaries": map[string]any{
				"macos-dmg": map[string]any{
					"filename": "AgentFlow-macos.dmg",
					"size":     9500000,
					"sha256":   "abc123",
					"url":      "/downloads/AgentFlow-macos.dmg",
				},
				"windows-amd64": map[string]any{
					"filename": "AgentFlow-windows-amd64.exe",
					"size":     9100000,
					"sha256":   "def456",
					"url":      "/downloads/AgentFlow-windows-amd64.exe",
				},
				"linux-amd64": map[string]any{
					"filename": "agent-flow-linux-amd64",
					"size":     8800000,
					"sha256":   "ghi789",
					"url":      "/downloads/agent-flow-linux-amd64",
				},
			},
		})
	}))
	defer mockServer.Close()

	homeDir := t.TempDir()
	userHome := t.TempDir()
	_ = config.Save(homeDir, config.Config{ServerURL: mockServer.URL})

	srv, ts := newTestServer(t, homeDir, userHome, nil)
	srv.version = "0.2.13"

	// 1. Update available
	resp := doLocalRequest(t, ts, http.MethodGet, "/api/local/update/check", nil)
	var body struct {
		OK    bool                       `json:"ok"`
		Check updater.DesktopCheckResult `json:"check"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !body.OK || !body.Check.HasUpdate || body.Check.RemoteVersion != "0.2.14" {
		t.Fatalf("unexpected update check response: status=%d body=%+v", resp.StatusCode, body)
	}

	// 2. Up to date
	remoteVer = "0.2.13"
	resp2 := doLocalRequest(t, ts, http.MethodGet, "/api/local/update/check", nil)
	var body2 struct {
		OK    bool                       `json:"ok"`
		Check updater.DesktopCheckResult `json:"check"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&body2); err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if body2.Check.HasUpdate || !body2.Check.UpToDate {
		t.Fatalf("expected UpToDate when remote==local, got %+v", body2.Check)
	}
}
