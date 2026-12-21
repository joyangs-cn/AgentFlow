package remote

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
)

func TestRemoteClientAllEndpoints(t *testing.T) {
	ctx := context.Background()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"status":        "ok",
			"version":       "1.2.3",
			"db_events":     42,
			"auth_required": true,
		})
	})
	mux.HandleFunc("GET /api/auth/me", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer mr_pat_secret" {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated": true,
			"auth_method":   "personal_token",
			"user": map[string]any{
				"id":            7,
				"username":      "zhangwei",
				"display_name":  "张伟",
				"role":          "member",
				"enterprise_id": "ent-default",
				"department_id": "dept-14903ac123ba",
			},
		})
	})
	mux.HandleFunc("GET /api/v1/sessions", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("start_date") != "2026-12-01" || q.Get("end_date") != "2026-12-04" || q.Get("agent") != "claude-code" {
			t.Fatalf("unexpected query params: %v", q)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"days":       4,
			"start_date": "2026-12-01",
			"end_date":   "2026-12-04",
			"total":      1,
			"sessions": []map[string]any{
				{
					"session_id":   "sess-100",
					"agent_type":   "claude-code",
					"project_key":  "demo",
					"project_name": "Demo",
					"title":        "Fix auth",
					"total_events": 3,
					"total_tokens": 1500,
				},
			},
		})
	})
	mux.HandleFunc("GET /api/v1/sessions/sess-100", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("limit") != "50" {
			t.Fatalf("expected limit=50, got %q", r.URL.Query().Get("limit"))
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"session":      map[string]any{"session_id": "sess-100", "title": "Fix auth"},
			"events":       []map[string]any{{"event_uid": "e1", "prompt": "hi"}},
			"total_events": 1,
			"files_touched": []map[string]any{
				{"path": "main.go", "touch_count": 2},
			},
			"shares":      []any{},
			"share_links": []any{},
		})
	})
	mux.HandleFunc("DELETE /api/v1/sessions/sess-100", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":             true,
			"session_id":     "sess-100",
			"deleted_events": 3,
			"revoked_shares": 1,
			"revoked_links":  1,
		})
	})
	mux.HandleFunc("POST /api/v1/sessions/batch-delete", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			SessionIDs []string `json:"session_ids"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.SessionIDs) != 2 {
			t.Fatalf("unexpected batch delete body: %+v err=%v", body, err)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":               true,
			"deleted_sessions": 2,
			"deleted_events":   5,
			"results": []map[string]any{
				{"session_id": "s1", "ok": true, "deleted_events": 2},
				{"session_id": "s2", "ok": true, "deleted_events": 3},
			},
		})
	})
	mux.HandleFunc("GET /api/v1/shares/colleagues", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"enterprise":  map[string]any{"id": "ent-default", "name": "Default"},
			"departments": []map[string]any{{"id": "dept-1", "name": "R&D"}},
			"users":       []map[string]any{{"id": 2, "username": "lisi", "display_name": "李四"}},
		})
	})
	mux.HandleFunc("GET /api/v1/shares", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("box") != "received" || r.URL.Query().Get("unacknowledged_only") != "true" {
			t.Fatalf("unexpected shares query: %v", r.URL.Query())
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"box":                  "received",
			"total":                1,
			"received_count":       1,
			"unacknowledged_count": 1,
			"shares": []map[string]any{
				{"id": "shr_1", "session_id": "sess-100", "title": "Handoff", "stage": "review"},
			},
		})
	})
	mux.HandleFunc("POST /api/v1/shares", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusCreated, map[string]any{
			"ok": true,
			"share": map[string]any{
				"id":         "shr_new",
				"session_id": "sess-100",
				"title":      "New Share",
				"status":     "active",
			},
		})
	})
	mux.HandleFunc("GET /api/v1/shares/shr_1", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"share":                   map[string]any{"id": "shr_1", "title": "Handoff"},
			"session":                 map[string]any{"session_id": "sess-100"},
			"events":                  []map[string]any{{"event_uid": "e1"}},
			"total_events_in_session": 1,
			"memory_brief":            "Summary brief",
		})
	})
	mux.HandleFunc("POST /api/v1/shares/shr_1/ack", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"share_id": "shr_1",
			"receipt":  map[string]any{"user_id": 7, "status": "acknowledged"},
		})
	})
	mux.HandleFunc("DELETE /api/v1/shares/shr_1", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"id":     "shr_1",
			"status": "revoked",
		})
	})
	mux.HandleFunc("POST /api/v1/shares/links", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusCreated, map[string]any{
			"ok": true,
			"link": map[string]any{
				"id":        "slk_1",
				"token":     "tok123",
				"share_url": "https://example.test/?public_share=tok123",
			},
		})
	})
	mux.HandleFunc("GET /api/v1/shares/links", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("session_id") != "sess-100" {
			t.Fatalf("expected session_id=sess-100, got %q", r.URL.Query().Get("session_id"))
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"total": 1,
			"links": []map[string]any{
				{"id": "slk_1", "session_id": "sess-100", "status": "active"},
			},
		})
	})
	mux.HandleFunc("DELETE /api/v1/shares/links/slk_1", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"id":     "slk_1",
			"status": "revoked",
		})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	client := NewClient(config.Config{
		ServerURL: srv.URL + "/",
		APIKey:    "mr_pat_secret",
	})

	health, err := client.GetHealth(ctx)
	if err != nil || health.Status != "ok" || health.DBEvents != 42 {
		t.Fatalf("GetHealth unexpected: %+v err=%v", health, err)
	}

	me, err := client.GetAuthMe(ctx)
	if err != nil || !me.Authenticated || me.User == nil || me.User.Username != "zhangwei" {
		t.Fatalf("GetAuthMe unexpected: %+v err=%v", me, err)
	}
	if me.User.DepartmentID == nil || *me.User.DepartmentID != "dept-14903ac123ba" {
		t.Fatalf("expected string department_id, got %+v", me.User.DepartmentID)
	}

	sessions, err := client.ListSessions(ctx, ListSessionsOptions{
		StartDate: "2026-12-01",
		EndDate:   "2026-12-04",
		Agent:     "claude-code",
	})
	if err != nil || sessions.Total != 1 || len(sessions.Sessions) != 1 || sessions.Sessions[0].SessionID != "sess-100" {
		t.Fatalf("ListSessions unexpected: %+v err=%v", sessions, err)
	}

	detail, err := client.GetSessionDetail(ctx, "sess-100", 50)
	if err != nil || detail.Session.SessionID != "sess-100" || len(detail.Events) != 1 {
		t.Fatalf("GetSessionDetail unexpected: %+v err=%v", detail, err)
	}

	delResp, err := client.DeleteSession(ctx, "sess-100")
	if err != nil || !delResp.OK || delResp.DeletedEvents != 3 {
		t.Fatalf("DeleteSession unexpected: %+v err=%v", delResp, err)
	}

	batchResp, err := client.BatchDeleteSessions(ctx, []string{"s1", "s2"})
	if err != nil || batchResp.DeletedSessions != 2 || batchResp.DeletedEvents != 5 {
		t.Fatalf("BatchDeleteSessions unexpected: %+v err=%v", batchResp, err)
	}

	colleagues, err := client.ListColleagues(ctx, "")
	if err != nil || len(colleagues.Users) != 1 || colleagues.Users[0].Username != "lisi" {
		t.Fatalf("ListColleagues unexpected: %+v err=%v", colleagues, err)
	}

	shares, err := client.ListShares(ctx, ListSharesOptions{Box: "received", UnacknowledgedOnly: true})
	if err != nil || shares.Total != 1 || shares.Shares[0].ID != "shr_1" {
		t.Fatalf("ListShares unexpected: %+v err=%v", shares, err)
	}

	createdShare, err := client.CreateShare(ctx, CreateShareRequest{SessionID: "sess-100", UserIDs: []int64{2}})
	if err != nil || createdShare.ID != "shr_new" {
		t.Fatalf("CreateShare unexpected: %+v err=%v", createdShare, err)
	}

	shareDetail, err := client.GetShareDetail(ctx, "shr_1", GetShareDetailOptions{})
	if err != nil || shareDetail.Share.ID != "shr_1" || shareDetail.MemoryBrief != "Summary brief" {
		t.Fatalf("GetShareDetail unexpected: %+v err=%v", shareDetail, err)
	}

	ackResp, err := client.AckShare(ctx, "shr_1", AckShareRequest{MemoryNote: "Got it"})
	if err != nil || !ackResp.OK || ackResp.Receipt == nil || ackResp.Receipt.Status != "acknowledged" {
		t.Fatalf("AckShare unexpected: %+v err=%v", ackResp, err)
	}

	revokeShareResp, err := client.RevokeShare(ctx, "shr_1")
	if err != nil || !revokeShareResp.OK || revokeShareResp.Status != "revoked" {
		t.Fatalf("RevokeShare unexpected: %+v err=%v", revokeShareResp, err)
	}

	hours := 72
	link, err := client.CreateShareLink(ctx, CreateShareLinkRequest{SessionID: "sess-100", ExpiresInHours: &hours})
	if err != nil || link.ID != "slk_1" || link.ShareURL == "" {
		t.Fatalf("CreateShareLink unexpected: %+v err=%v", link, err)
	}

	links, err := client.ListShareLinks(ctx, "sess-100", false)
	if err != nil || links.Total != 1 || len(links.Links) != 1 || links.Links[0].ID != "slk_1" {
		t.Fatalf("ListShareLinks unexpected: %+v err=%v", links, err)
	}

	revokeLinkResp, err := client.RevokeShareLink(ctx, "slk_1")
	if err != nil || !revokeLinkResp.OK || revokeLinkResp.Status != "revoked" {
		t.Fatalf("RevokeShareLink unexpected: %+v err=%v", revokeLinkResp, err)
	}
}

func TestRemoteClientErrors(t *testing.T) {
	ctx := context.Background()

	emptyClient := NewClient(config.Config{})
	if _, err := emptyClient.GetHealth(ctx); !errors.Is(err, ErrNoServerURL) {
		t.Fatalf("expected ErrNoServerURL, got %v", err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "session missing"})
	}))
	defer srv.Close()

	client := NewClient(config.Config{ServerURL: srv.URL})
	_, err := client.GetSessionDetail(ctx, "missing", 10)
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusNotFound || apiErr.Message != "session missing" {
		t.Fatalf("expected *APIError 404 'session missing', got %v", err)
	}
}

func TestRemoteClientV010Fallbacks(t *testing.T) {
	ctx := context.Background()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/auth/me", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated": true,
			"user": map[string]any{
				"id":            9,
				"username":      "lisi",
				"enterprise_id": "ent-1",
				"department_id": nil,
			},
		})
	})
	mux.HandleFunc("GET /api/v1/shares/my-sessions", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"days":  30,
			"total": 3,
			"sessions": []map[string]any{
				{
					"session_id":        "sess-a",
					"project_key":       "proj-alpha",
					"project_name":      "Alpha",
					"agent_type":        "claude-code",
					"agents_used":       []string{"claude-code"},
					"title":             "Alpha work",
					"total_events":      2,
					"first_activity_at": "2026-12-02T10:00:00Z",
					"last_activity_at":  "2026-12-03T10:00:00Z",
				},
				{
					"session_id":        "sess-b",
					"project_key":       "proj-beta",
					"project_name":      "Beta",
					"agent_type":        "codex",
					"agents_used":       []string{"codex"},
					"title":             "Beta work",
					"total_events":      1,
					"first_activity_at": "2026-11-20T10:00:00Z",
					"last_activity_at":  "2026-11-20T11:00:00Z",
				},
				{
					"session_id":        "sess-c",
					"project_key":       "proj-alpha",
					"project_name":      "Alpha",
					"agent_type":        "cursor",
					"agents_used":       []string{"cursor"},
					"title":             "Alpha cursor",
					"total_events":      1,
					"first_activity_at": "2026-12-03T12:00:00Z",
					"last_activity_at":  "2026-12-03T12:05:00Z",
				},
			},
		})
	})
	mux.HandleFunc("GET /api/v1/projects/proj-alpha/timeline", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("session_id") != "sess-a" {
			t.Fatalf("expected session_id=sess-a, got %q", r.URL.Query().Get("session_id"))
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"project": map[string]any{
				"project_key":    "proj-alpha",
				"workspace_path": "/work/alpha",
				"git_repo":       "github.com/org/alpha",
				"git_branch":     "main",
				"total_events":   2,
			},
			"files_touched": []map[string]any{
				{"path": "app.go", "touch_count": 2},
			},
			"events": []map[string]any{
				{"event_uid": "ev-1", "session_id": "sess-a", "prompt": "step 1"},
				{"event_uid": "ev-2", "session_id": "sess-a", "prompt": "step 2"},
			},
		})
	})
	// Simulate v0.1.0 server returning 404 "Unknown API route" for unimplemented endpoints.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "Unknown API route"})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	client := NewClient(config.Config{ServerURL: srv.URL, APIKey: "mr_pat_v010"})

	// 1. GetAuthMe with null department_id
	me, err := client.GetAuthMe(ctx)
	if err != nil || me.User == nil || me.User.DepartmentID != nil {
		t.Fatalf("expected nil DepartmentID on null JSON, got %+v err=%v", me, err)
	}

	// 2. ListSessions fallback + client-side filtering
	tz := 0
	listResp, err := client.ListSessions(ctx, ListSessionsOptions{
		StartDate:   "2026-12-01",
		EndDate:     "2026-12-04",
		TzOffsetMin: &tz,
		Agent:       "claude-code",
		Project:     "alpha",
	})
	if err != nil {
		t.Fatalf("ListSessions fallback failed: %v", err)
	}
	if listResp.Total != 1 || len(listResp.Sessions) != 1 || listResp.Sessions[0].SessionID != "sess-a" {
		t.Fatalf("unexpected ListSessions fallback result: %+v", listResp)
	}

	// 3. GetSessionDetail fallback
	detail, err := client.GetSessionDetail(ctx, "sess-a", 50)
	if err != nil {
		t.Fatalf("GetSessionDetail fallback failed: %v", err)
	}
	if detail.Session.SessionID != "sess-a" || detail.Session.WorkspacePath != "/work/alpha" ||
		detail.TotalEvents != 2 || len(detail.Events) != 2 || len(detail.FilesTouched) != 1 {
		t.Fatalf("unexpected GetSessionDetail fallback result: %+v", detail)
	}

	// GetSessionDetail fallback when session missing -> 404
	if _, err := client.GetSessionDetail(ctx, "nonexistent", 50); err == nil {
		t.Fatalf("expected 404 error for missing session in fallback")
	} else {
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 APIError, got %v", err)
		}
	}

	// 4. ListShareLinks fallback -> empty list
	links, err := client.ListShareLinks(ctx, "sess-a", false)
	if err != nil || links.Total != 0 || len(links.Links) != 0 {
		t.Fatalf("unexpected ListShareLinks fallback: %+v err=%v", links, err)
	}

	// 5. DeleteSession, BatchDeleteSessions, CreateShareLink -> 501 upgrade message
	for name, callErr := range map[string]error{
		"DeleteSession": func() error { _, e := client.DeleteSession(ctx, "sess-a"); return e }(),
		"BatchDeleteSessions": func() error {
			_, e := client.BatchDeleteSessions(ctx, []string{"sess-a"})
			return e
		}(),
		"CreateShareLink": func() error {
			_, e := client.CreateShareLink(ctx, CreateShareLinkRequest{SessionID: "sess-a"})
			return e
		}(),
	} {
		var apiErr *APIError
		if !errors.As(callErr, &apiErr) || apiErr.StatusCode != http.StatusNotImplemented {
			t.Fatalf("%s expected 501 APIError, got %v", name, callErr)
		}
	}
}

func TestRemoteClientMineOnlyTzOffsetAndViewerDecoding(t *testing.T) {
	ctx := context.Background()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/sessions", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("mine_only") != "1" {
			t.Fatalf("expected mine_only=1, got %q", q.Get("mine_only"))
		}
		if q.Get("tz_offset") != "-480" || q.Get("tz_offset_min") != "-480" {
			t.Fatalf("expected tz_offset=-480 and tz_offset_min=-480, got %v", q)
		}
		if q.Get("employee_id") != "emp-admin" {
			t.Fatalf("expected employee_id=emp-admin, got %q", q.Get("employee_id"))
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"days":       1,
			"start_date": "2026-12-04",
			"end_date":   "2026-12-04",
			"total":      1,
			"viewer": map[string]any{
				"role":         "org_admin",
				"is_admin":     true,
				"employee_id":  "emp-admin",
				"username":     "admin",
				"display_name": "Admin",
				"email":        "admin@example.com",
			},
			"sessions": []map[string]any{
				{
					"session_id":     "sess-mine-1",
					"employee_id":    "emp-admin",
					"employee_email": "admin@example.com",
					"is_mine":        true,
					"title":          "My Today Session",
				},
			},
		})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	client := NewClient(config.Config{
		ServerURL: srv.URL,
		APIKey:    "mr_pat_admin",
		Employee:  model.Employee{ID: "emp-admin"},
	})
	tz := -480
	res, err := client.ListSessions(ctx, ListSessionsOptions{
		Days:        1,
		TzOffsetMin: &tz,
		MineOnly:    true,
		EmployeeID:  "emp-admin",
	})
	if err != nil {
		t.Fatalf("ListSessions failed: %v", err)
	}
	if res.Viewer == nil || !res.Viewer.IsAdmin || res.Viewer.Role != "org_admin" || res.Viewer.EmployeeID != "emp-admin" {
		t.Fatalf("unexpected viewer decoded: %+v", res.Viewer)
	}
	if len(res.Sessions) != 1 || !res.Sessions[0].IsMine || res.Sessions[0].EmployeeEmail != "admin@example.com" {
		t.Fatalf("unexpected session fields: %+v", res.Sessions)
	}

	// Verify v0.1.0 fallback MineOnly filtering by c.cfg.Employee.ID
	muxV010 := http.NewServeMux()
	muxV010.HandleFunc("GET /api/v1/shares/my-sessions", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"days": 1,
			"sessions": []map[string]any{
				{"session_id": "s-own", "employee_id": "emp-admin", "last_activity_at": "2026-12-04T09:00:00Z"},
				{"session_id": "s-other", "employee_id": "emp-bob", "last_activity_at": "2026-12-04T09:05:00Z"},
			},
		})
	})
	muxV010.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "Unknown API route"})
	})
	srvV010 := httptest.NewServer(muxV010)
	defer srvV010.Close()

	clientV010 := NewClient(config.Config{
		ServerURL: srvV010.URL,
		APIKey:    "mr_pat_admin",
		Employee:  model.Employee{ID: "emp-admin"},
	})
	fbRes, err := clientV010.ListSessions(ctx, ListSessionsOptions{Days: 1, MineOnly: true})
	if err != nil {
		t.Fatalf("v0.1.0 fallback ListSessions failed: %v", err)
	}
	if fbRes.Total != 1 || len(fbRes.Sessions) != 1 || fbRes.Sessions[0].SessionID != "s-own" {
		t.Fatalf("expected fallback MineOnly to keep only s-own, got %+v", fbRes)
	}
}

func TestRemoteClientDashboardOverviewAndSessionDetailSubagentSummaries(t *testing.T) {
	ctx := context.Background()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/dashboard/overview", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("days") != "1" || q.Get("mine_only") != "1" || q.Get("tz_offset") != "-480" || q.Get("tz_offset_min") != "-480" {
			t.Fatalf("unexpected overview query: %v", q)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"days": 1,
			"viewer": map[string]any{
				"role":     "org_admin",
				"is_admin": true,
			},
			"totals": map[string]any{
				"events": 5,
			},
		})
	})
	mux.HandleFunc("GET /api/v1/sessions/sess-folded", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"session":         map[string]any{"session_id": "sess-folded", "title": "Root Task"},
			"events":          []map[string]any{{"event_uid": "e1", "prompt": "Build it", "response_summary": "Built"}},
			"total_events":    1,
			"raw_event_count": 6,
			"subagent_summaries": []map[string]any{
				{
					"subagent_key":     "sub-1",
					"subagent_name":    "Swarm Worker (core)",
					"model":            "gemini-2.5-pro",
					"event_count":      4,
					"total_tokens":     1200,
					"tools_used":       []string{"read_file", "edit_file"},
					"latest_summary":   "Updated core module",
					"last_activity_at": "2026-12-04T12:00:00Z",
				},
			},
		})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	client := NewClient(config.Config{ServerURL: srv.URL, APIKey: "mr_pat_test"})
	tz := -480
	ov, err := client.GetDashboardOverview(ctx, DashboardOverviewOptions{
		Days:        1,
		TzOffsetMin: &tz,
		MineOnly:    true,
	})
	if err != nil {
		t.Fatalf("GetDashboardOverview failed: %v", err)
	}
	if totals, ok := ov["totals"].(map[string]any); !ok || totals["events"] != float64(5) {
		t.Fatalf("unexpected overview payload: %+v", ov)
	}

	detail, err := client.GetSessionDetail(ctx, "sess-folded", 100)
	if err != nil {
		t.Fatalf("GetSessionDetail failed: %v", err)
	}
	if detail.RawEventCount != 6 || len(detail.SubagentSummaries) != 1 {
		t.Fatalf("unexpected RawEventCount/SubagentSummaries: raw=%d subs=%+v", detail.RawEventCount, detail.SubagentSummaries)
	}
	if detail.SubagentSummaries[0].SubagentName != "Swarm Worker (core)" || detail.SubagentSummaries[0].TotalTokens != 1200 {
		t.Fatalf("unexpected subagent summary: %+v", detail.SubagentSummaries[0])
	}
}

func TestRemoteClientProjectMultiSessionSharesAndLinks(t *testing.T) {
	ctx := context.Background()

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/shares", func(w http.ResponseWriter, r *http.Request) {
		var body CreateShareRequest
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.ShareScope != "project" || len(body.SessionIDs) != 2 || body.ProjectKey != "proj-x" || len(body.AgentTypes) != 1 || body.AgentTypes[0] != "claude-code" {
			t.Fatalf("unexpected project CreateShareRequest: %+v", body)
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"ok": true,
			"share": map[string]any{
				"id":            "shr_proj_1",
				"session_id":    "s-cl-1",
				"share_scope":   "project",
				"session_ids":   []string{"s-cl-1", "s-cl-2"},
				"session_count": 2,
				"agent_types":   []string{"claude-code"},
				"project_key":   "proj-x",
				"project_name":  "Proj X",
				"title":         "Proj X（claude-code · 2 个会话）",
				"status":        "active",
			},
		})
	})
	mux.HandleFunc("GET /api/v1/shares/shr_proj_1", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"share": map[string]any{
				"id":            "shr_proj_1",
				"share_scope":   "project",
				"session_ids":   []string{"s-cl-1", "s-cl-2"},
				"session_count": 2,
				"agent_types":   []string{"claude-code"},
			},
			"session": map[string]any{"session_id": "s-cl-1", "project_key": "proj-x"},
			"sessions": []map[string]any{
				{
					"session":      map[string]any{"session_id": "s-cl-1", "title": "Turn A"},
					"events":       []map[string]any{{"event_uid": "e1", "prompt": "p1"}},
					"total_events": 1,
				},
				{
					"session":      map[string]any{"session_id": "s-cl-2", "title": "Turn B"},
					"events":       []map[string]any{{"event_uid": "e2", "prompt": "p2"}},
					"total_events": 1,
				},
			},
		})
	})
	mux.HandleFunc("POST /api/v1/shares/links", func(w http.ResponseWriter, r *http.Request) {
		var body CreateShareLinkRequest
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.ShareScope != "project" || body.ProjectKey != "proj-x" || len(body.SessionIDs) != 2 {
			t.Fatalf("unexpected project CreateShareLinkRequest: %+v", body)
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"ok": true,
			"link": map[string]any{
				"id":            "slk_proj_1",
				"token":         "tok-proj",
				"share_scope":   "project",
				"session_ids":   []string{"s-cl-1", "s-cl-2"},
				"session_count": 2,
				"agent_types":   []string{"claude-code"},
				"project_key":   "proj-x",
				"share_url":     "https://example.test/s/tok-proj",
			},
		})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	client := NewClient(config.Config{ServerURL: srv.URL, APIKey: "mr_pat_test"})
	share, err := client.CreateShare(ctx, CreateShareRequest{
		ShareScope:  "project",
		SessionIDs:  []string{"s-cl-1", "s-cl-2"},
		ProjectKey:  "proj-x",
		ProjectName: "Proj X",
		AgentTypes:  []string{"claude-code"},
		UserIDs:     []int64{2},
	})
	if err != nil || share.ShareScope != "project" || share.SessionCount != 2 || len(share.SessionIDs) != 2 {
		t.Fatalf("unexpected CreateShare project result: share=%+v err=%v", share, err)
	}

	detail, err := client.GetShareDetail(ctx, "shr_proj_1", GetShareDetailOptions{})
	if err != nil || len(detail.Sessions) != 2 || detail.Sessions[1].Session.SessionID != "s-cl-2" {
		t.Fatalf("unexpected GetShareDetail bundled sessions: detail=%+v err=%v", detail, err)
	}

	link, err := client.CreateShareLink(ctx, CreateShareLinkRequest{
		ShareScope:  "project",
		SessionIDs:  []string{"s-cl-1", "s-cl-2"},
		ProjectKey:  "proj-x",
		ProjectName: "Proj X",
		AgentTypes:  []string{"claude-code"},
	})
	if err != nil || link.ShareScope != "project" || link.SessionCount != 2 || len(link.AgentTypes) != 1 {
		t.Fatalf("unexpected CreateShareLink project result: link=%+v err=%v", link, err)
	}
}

func TestRemoteClientShareArtifactsUploadDownloadDelete(t *testing.T) {
	ctx := context.Background()
	payload := "# Deliverable PRD\n\nSection 1..."

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/shares/shr_1/artifacts", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("filename") != "设计方案.md" || q.Get("stage") != "product" || q.Get("round_number") != "2" {
			t.Fatalf("unexpected upload query params: %v", q)
		}
		if r.Header.Get("Content-Type") != "text/markdown" {
			t.Fatalf("unexpected Content-Type: %q", r.Header.Get("Content-Type"))
		}
		raw, _ := io.ReadAll(r.Body)
		if string(raw) != payload {
			t.Fatalf("uploaded body = %q, want %q", string(raw), payload)
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"ok": true,
			"artifact": map[string]any{
				"id":           "art_1",
				"share_id":     "shr_1",
				"stage":        "product",
				"round_number": 2,
				"file_name":    "设计方案.md",
				"mime_type":    "text/markdown",
				"file_size":    len(raw),
				"text_preview": payload,
			},
			"mcp_prompt": "updated prompt with art_1",
		})
	})
	mux.HandleFunc("GET /api/v1/shares/shr_1/artifacts/art_1/download", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("inline") != "1" {
			t.Fatalf("expected inline=1 query param")
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", `inline; filename="design.md"`)
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("DELETE /api/v1/shares/shr_1/artifacts/art_1", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": "art_1", "status": "deleted"})
	})
	mux.HandleFunc("POST /api/v1/shares/links/slk_1/artifacts", func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		writeJSON(w, http.StatusCreated, map[string]any{
			"ok": true,
			"artifact": map[string]any{
				"id":        "art_link_1",
				"link_id":   "slk_1",
				"file_name": r.URL.Query().Get("filename"),
				"file_size": len(raw),
			},
		})
	})
	mux.HandleFunc("DELETE /api/v1/shares/links/slk_1/artifacts/art_link_1", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": "art_link_1", "status": "deleted"})
	})
	mux.HandleFunc("GET /api/v1/shares/shr_1", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"share": map[string]any{
				"id":                   "shr_1",
				"artifact_count":       1,
				"chain_artifact_count": 2,
				"artifacts":            []map[string]any{{"id": "art_1", "file_name": "设计方案.md"}},
			},
			"session":   map[string]any{"session_id": "s1"},
			"artifacts": []map[string]any{{"id": "art_1", "file_name": "设计方案.md"}},
			"chain_artifacts": []map[string]any{
				{"id": "art_0", "file_name": "notes.txt", "round_number": 1},
				{"id": "art_1", "file_name": "设计方案.md", "round_number": 2},
			},
		})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	// Verify transferHTTPClient defaults to 5-minute timeout when HTTPClient is nil
	nilHTTPClient := &Client{ServerURL: srv.URL, APIKey: "mr_pat_test"}
	if gotTimeout := nilHTTPClient.transferHTTPClient().Timeout; gotTimeout != 5*time.Minute {
		t.Fatalf("expected 5m transfer timeout when HTTPClient==nil, got %v", gotTimeout)
	}

	detRes, err := nilHTTPClient.UploadShareArtifactDetailed(ctx, "shr_1", strings.NewReader(payload), UploadArtifactMeta{
		FileName:    "设计方案.md",
		MimeType:    "text/markdown",
		ContentSize: int64(len(payload)),
		Stage:       "product",
		Note:        "v1",
		RoundNumber: 2,
	})
	if err != nil || detRes.Artifact == nil || detRes.Artifact.ID != "art_1" || detRes.MCPPrompt != "updated prompt with art_1" {
		t.Fatalf("UploadShareArtifactDetailed unexpected: res=%+v err=%v", detRes, err)
	}

	art, err := nilHTTPClient.UploadShareArtifact(ctx, "shr_1", strings.NewReader(payload), UploadArtifactMeta{
		FileName:    "设计方案.md",
		MimeType:    "text/markdown",
		ContentSize: int64(len(payload)),
		Stage:       "product",
		Note:        "v1",
		RoundNumber: 2,
	})
	if err != nil || art.ID != "art_1" || art.RoundNumber != 2 || art.TextPreview != payload {
		t.Fatalf("UploadShareArtifact unexpected: art=%+v err=%v", art, err)
	}

	stream, err := nilHTTPClient.DownloadShareArtifact(ctx, "shr_1", "art_1", true)
	if err != nil {
		t.Fatalf("DownloadShareArtifact failed: %v", err)
	}
	downloaded, _ := io.ReadAll(stream.Body)
	_ = stream.Body.Close()
	if string(downloaded) != payload || stream.FileName != "design.md" {
		t.Fatalf("unexpected DownloadShareArtifact: body=%q filename=%q", string(downloaded), stream.FileName)
	}

	detail, err := nilHTTPClient.GetShareDetail(ctx, "shr_1", GetShareDetailOptions{})
	if err != nil || detail.Share.ChainArtifactCount != 2 || len(detail.ChainArtifacts) != 2 {
		t.Fatalf("unexpected GetShareDetail artifacts: detail=%+v err=%v", detail, err)
	}

	if err := nilHTTPClient.DeleteShareArtifact(ctx, "shr_1", "art_1"); err != nil {
		t.Fatalf("DeleteShareArtifact failed: %v", err)
	}

	linkArt, err := nilHTTPClient.UploadShareLinkArtifact(ctx, "slk_1", strings.NewReader("spec"), UploadArtifactMeta{
		FileName: "spec.txt",
		MimeType: "text/plain",
	})
	if err != nil || linkArt.ID != "art_link_1" || linkArt.LinkID != "slk_1" {
		t.Fatalf("UploadShareLinkArtifact unexpected: art=%+v err=%v", linkArt, err)
	}

	if err := nilHTTPClient.DeleteShareLinkArtifact(ctx, "slk_1", "art_link_1"); err != nil {
		t.Fatalf("DeleteShareLinkArtifact failed: %v", err)
	}
}

func TestUpdateKnowledgeRequestTagsMarshal(t *testing.T) {
	pinned := true
	rawOmit, err := json.Marshal(UpdateKnowledgeRequest{IsPinned: &pinned})
	if err != nil {
		t.Fatalf("marshal omit failed: %v", err)
	}
	if strings.Contains(string(rawOmit), `"tags"`) {
		t.Fatalf("expected tags omitted when nil, got %s", string(rawOmit))
	}

	empty := []string{}
	rawClear, err := json.Marshal(UpdateKnowledgeRequest{Tags: &empty})
	if err != nil {
		t.Fatalf("marshal empty slice failed: %v", err)
	}
	if !strings.Contains(string(rawClear), `"tags":[]`) {
		t.Fatalf("expected tags:[] when clearing tags, got %s", string(rawClear))
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
