package gui

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/remote"
)

func TestRelayPollerNotifiesOnlyOnNewPendingShares(t *testing.T) {
	var (
		mu     sync.Mutex
		shares = []remote.SessionShare{
			{
				ID:           "shr_init_1",
				Title:        "历史已存在接力",
				SharedByName: "林产品",
				ProjectName:  "AgentFlow",
				MyStatus:     "pending",
			},
		}
		unackCount = 1
	)

	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/shares" {
			http.NotFound(w, r)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(remote.ListSharesResponse{
			Box:                 "received",
			Total:               len(shares),
			ReceivedCount:       len(shares),
			UnacknowledgedCount: unackCount,
			Shares:              shares,
		})
	}))
	defer remoteSrv.Close()

	homeDir := t.TempDir()
	if err := config.Save(homeDir, config.Config{
		ServerURL: remoteSrv.URL,
		APIKey:    "mr_pat_test_relay_poll",
	}); err != nil {
		t.Fatalf("Save config: %v", err)
	}

	srv, err := NewServer(Options{
		HomeDir:              homeDir,
		UserHome:             t.TempDir(),
		Version:              "0.2.15-test",
		SkipPersistGUIConfig: true,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	type note struct {
		title, subtitle, body, tab string
		extra                      map[string]string
	}
	var notes []note
	st := newRelayPollState(func(title, subtitle, body, tab string, extra map[string]string) {
		notes = append(notes, note{title: title, subtitle: subtitle, body: body, tab: tab, extra: extra})
	})

	ctx := context.Background()

	// 1. Initial seed: should NOT notify.
	srv.pollRelayOnce(ctx, st)
	if !st.initialized {
		t.Fatalf("expected poller initialized after first poll")
	}
	if len(notes) != 0 {
		t.Fatalf("expected 0 notifications on initial seed, got %+v", notes)
	}

	// 2. Same shares: should NOT notify.
	srv.pollRelayOnce(ctx, st)
	if len(notes) != 0 {
		t.Fatalf("expected 0 notifications when shares unchanged, got %+v", notes)
	}

	// 3. New pending share arrives + an already acknowledged share: notify once for pending only.
	mu.Lock()
	shares = append([]remote.SessionShare{
		{
			ID:           "shr_new_pending",
			Title:        "请接力前端登录弹窗",
			SharedByName: "苏设计",
			ProjectName:  "AgentReporter",
			MyStatus:     "pending",
		},
		{
			ID:           "shr_new_acked",
			Title:        "无需提醒的已确认任务",
			SharedByName: "苏设计",
			ProjectName:  "AgentReporter",
			MyStatus:     "acknowledged",
		},
	}, shares...)
	unackCount = 2
	mu.Unlock()

	srv.pollRelayOnce(ctx, st)
	if len(notes) != 1 {
		t.Fatalf("expected 1 notification for new pending share, got %+v", notes)
	}
	if (notes[0].title != "AgentFlow 团队接力" && notes[0].title != "AgentFlow Team Relay") || notes[0].body != "请接力前端登录弹窗" || notes[0].tab != "relay" || notes[0].extra["subtab"] != "received" {
		t.Fatalf("unexpected notification payload: %+v", notes[0])
	}

	// 4. Subsequent poll with same shares: no duplicate notification.
	srv.pollRelayOnce(ctx, st)
	if len(notes) != 1 {
		t.Fatalf("expected no duplicate notification on next poll, got %+v", notes)
	}
}

func TestRelayPollerResetsBaselineOnServerSwitch(t *testing.T) {
	var (
		mu      sync.Mutex
		shares1 = []remote.SessionShare{{ID: "shr_srv1", Title: "Srv1 Share", MyStatus: "pending"}}
		shares2 = []remote.SessionShare{{ID: "shr_srv2_existing", Title: "Srv2 Preexisting", MyStatus: "pending"}}
	)

	makeSrv := func(getShares func() []remote.SessionShare) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/shares" {
				http.NotFound(w, r)
				return
			}
			mu.Lock()
			list := append([]remote.SessionShare(nil), getShares()...)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(remote.ListSharesResponse{
				Box:           "received",
				Total:         len(list),
				ReceivedCount: len(list),
				Shares:        list,
			})
		}))
	}

	srv1 := makeSrv(func() []remote.SessionShare { return shares1 })
	defer srv1.Close()
	srv2 := makeSrv(func() []remote.SessionShare { return shares2 })
	defer srv2.Close()

	homeDir := t.TempDir()
	if err := config.Save(homeDir, config.Config{ServerURL: srv1.URL, APIKey: "mr_pat_1"}); err != nil {
		t.Fatalf("Save srv1 config: %v", err)
	}
	srv, err := NewServer(Options{
		HomeDir:              homeDir,
		UserHome:             t.TempDir(),
		Version:              "0.2.16-test",
		SkipPersistGUIConfig: true,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	var notified []string
	st := newRelayPollState(func(title, subtitle, body, tab string, extra map[string]string) {
		notified = append(notified, body)
	})
	ctx := context.Background()

	// Seed srv1 baseline
	srv.pollRelayOnce(ctx, st)
	if len(notified) != 0 {
		t.Fatalf("expected 0 notifications on srv1 seed, got %v", notified)
	}

	// Switch to srv2 -> should re-seed baseline without notifying for pre-existing shr_srv2_existing
	if err := config.Save(homeDir, config.Config{ServerURL: srv2.URL, APIKey: "mr_pat_2"}); err != nil {
		t.Fatalf("Save srv2 config: %v", err)
	}
	srv.pollRelayOnce(ctx, st)
	if len(notified) != 0 || !st.seen["shr_srv2_existing"] || st.seen["shr_srv1"] {
		t.Fatalf("expected baseline reset on server switch without spurious notification; notified=%v seen=%v", notified, st.seen)
	}

	// New share arrives on srv2 -> should notify once
	mu.Lock()
	shares2 = append([]remote.SessionShare{{ID: "shr_srv2_new", Title: "Srv2 New", MyStatus: "pending"}}, shares2...)
	mu.Unlock()
	srv.pollRelayOnce(ctx, st)
	if len(notified) != 1 || notified[0] != "Srv2 New" {
		t.Fatalf("expected 1 notification for Srv2 New, got %v", notified)
	}
}
