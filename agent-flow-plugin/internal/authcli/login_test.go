package authcli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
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

func TestExchangeCodeImportsConfigAndDetectsConsumed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/auth/cli/exchange" || r.Method != http.MethodPost {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var body struct {
			ExchangeCode string `json:"exchange_code"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch body.ExchangeCode {
		case "AF-WXYZ-2345":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "approved",
				"config": map[string]any{
					"server_url":      "https://agent-reporter.modelpk.cn",
					"api_key":         "mr_pat_exchanged_key",
					"org":             "geekcloud",
					"enterprise_name": "极客云科技",
					"employee": map[string]any{
						"id":   "emp-009",
						"name": "李娜",
					},
				},
			})
		case "AF-USED-9999":
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "consumed",
				"error":  "该授权码已被使用",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "not_found",
				"error":  "授权码无效或已失效",
			})
		}
	}))
	defer srv.Close()

	res, err := ExchangeCode(context.Background(), srv.URL, config.Config{}, "AF-WXYZ-2345", nil)
	if err != nil {
		t.Fatalf("ExchangeCode failed: %v", err)
	}
	if res.Config.APIKey != "mr_pat_exchanged_key" || res.Config.Employee.ID != "emp-009" {
		t.Fatalf("unexpected exchanged config: %+v", res.Config)
	}

	_, errUsed := ExchangeCode(context.Background(), srv.URL, config.Config{}, "AF-USED-9999", nil)
	if !errors.Is(errUsed, ErrAuthCodeConsumed) {
		t.Fatalf("expected ErrAuthCodeConsumed, got %v", errUsed)
	}

	// Empty code error respects active language and preserves Language preference on merge.
	restoreEN := i18n.WithLang(i18n.LangEN)
	defer restoreEN()
	if _, errEmpty := ExchangeCode(context.Background(), srv.URL, config.Config{}, "", nil); errEmpty == nil || !strings.Contains(errEmpty.Error(), "authorization code") {
		t.Fatalf("expected English empty code error, got %v", errEmpty)
	}
	resPreserved, err := ExchangeCode(context.Background(), srv.URL, config.Config{Language: "en"}, "AF-WXYZ-2345", nil)
	if err != nil || resPreserved.Config.Language != "en" {
		t.Fatalf("expected Language=\"en\" preserved, got %+v err=%v", resPreserved.Config, err)
	}
}
