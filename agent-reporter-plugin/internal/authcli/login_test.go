package authcli

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestLoginFlowImportsAPIKeyAndIdentity(t *testing.T) {
	var polls atomic.Int32
	var openedURL string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/cli/start":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"request_id":       "req-123",
				"poll_secret":      "sec-xyz",
				"user_code":        "MR-ABCD",
				"authorize_url":    "https://example.test/?cli_auth=req-123&code=MR-ABCD",
				"expires_in":       600,
				"poll_interval_ms": 10,
			})
		case "/api/auth/cli/poll":
			n := polls.Add(1)
			if n < 2 {
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "pending"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "approved",
				"config": map[string]any{
					"server_url":      "https://agent-reporter.modelpk.cn",
					"api_key":         "mr_pat_test_imported_key",
					"org":             "geekcloud",
					"enterprise_name": "极客云科技",
					"employee": map[string]any{
						"id":         "emp-001",
						"name":       "张伟",
						"email":      "zhangwei@geekcloud.cn",
						"department": "平台架构组",
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var out bytes.Buffer
	res, err := Login(context.Background(), Options{
		ServerURL: srv.URL,
		OpenBrowser: func(u string) error {
			openedURL = u
			return nil
		},
		Out:          &out,
		PollInterval: 10 * time.Millisecond,
		Timeout:      2 * time.Second,
	})
	if err != nil {
		t.Fatalf("Login failed: %v", err)
	}
	if !strings.Contains(openedURL, "cli_auth=req-123") {
		t.Fatalf("expected openedURL to contain cli_auth, got %q", openedURL)
	}
	if res.Config.APIKey != "mr_pat_test_imported_key" ||
		res.Config.Org != "geekcloud" ||
		res.Config.Employee.ID != "emp-001" ||
		res.Config.Employee.Department != "平台架构组" {
		t.Fatalf("unexpected merged config: %+v", res.Config)
	}
	if !strings.Contains(out.String(), "MR-ABCD") {
		t.Fatalf("expected user code printed in output, got %q", out.String())
	}
}
