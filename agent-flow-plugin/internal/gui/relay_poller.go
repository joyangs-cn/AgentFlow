package gui

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"modelreporter/agent-flow/internal/remote"
)

const (
	relayPollInterval = 20 * time.Second
	relayPollTimeout  = 8 * time.Second
)

type relayPollState struct {
	initialized bool
	scopeKey    string
	seen        map[string]bool
	notifyFn    func(title, subtitle, body, tab string, extra map[string]string)
}

func newRelayPollState(notifyFn func(title, subtitle, body, tab string, extra map[string]string)) *relayPollState {
	return &relayPollState{
		seen:     make(map[string]bool),
		notifyFn: notifyFn,
	}
}

func (s *Server) startRelayPoller(ctx context.Context) {
	st := newRelayPollState(s.sendDesktopNotification)

	// Seed baseline shortly after startup, then poll every 20s.
	go func() {
		// Initial baseline fetch.
		s.pollRelayOnce(ctx, st)

		ticker := time.NewTicker(relayPollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.pollRelayOnce(ctx, st)
			}
		}
	}()
}

func (s *Server) pollRelayOnce(ctx context.Context, st *relayPollState) {
	if st == nil {
		return
	}
	rc, err := s.remoteClient()
	if err != nil || rc == nil || strings.TrimSpace(rc.APIKey) == "" {
		return
	}

	scopeKey := strings.TrimRight(strings.TrimSpace(rc.ServerURL), "/") + "|" + strings.TrimSpace(rc.APIKey)
	if st.scopeKey != scopeKey {
		st.scopeKey = scopeKey
		st.initialized = false
		st.seen = make(map[string]bool)
	}

	pollCtx, cancel := context.WithTimeout(ctx, relayPollTimeout)
	defer cancel()

	res, err := rc.ListShares(pollCtx, remote.ListSharesOptions{
		Box:   "received",
		Limit: 50,
	})
	if err != nil || res == nil {
		return
	}

	if !st.initialized {
		for _, sh := range res.Shares {
			if id := strings.TrimSpace(sh.ID); id != "" {
				st.seen[id] = true
			}
		}
		st.initialized = true
		return
	}

	var newPending []remote.SessionShare
	for _, sh := range res.Shares {
		id := strings.TrimSpace(sh.ID)
		if id == "" {
			continue
		}
		if !st.seen[id] {
			st.seen[id] = true
			myStatus := strings.ToLower(strings.TrimSpace(sh.MyStatus))
			if myStatus == "" || myStatus == "pending" {
				newPending = append(newPending, sh)
			}
		}
	}

	if len(newPending) == 0 {
		return
	}

	first := newPending[0]
	firstTitle := strings.TrimSpace(first.Title)
	if firstTitle == "" {
		firstTitle = "新的团队接力任务"
	}
	firstFrom := strings.TrimSpace(first.SharedByName)
	if firstFrom == "" {
		firstFrom = strings.TrimSpace(first.SharedByUsername)
	}
	if firstFrom == "" {
		firstFrom = "同事"
	}
	firstProj := strings.TrimSpace(first.ProjectName)
	if firstProj == "" {
		firstProj = strings.TrimSpace(first.ProjectKey)
	}

	var subtitle, body string
	if len(newPending) == 1 {
		if firstProj != "" {
			subtitle = fmt.Sprintf("来自 %s · %s", firstFrom, firstProj)
		} else {
			subtitle = fmt.Sprintf("来自 %s", firstFrom)
		}
		body = truncateNotifyBody(firstTitle, 80)
	} else {
		subtitle = fmt.Sprintf("收到 %d 条新的团队接力", len(newPending))
		body = truncateNotifyBody(fmt.Sprintf("%s 等 %d 条任务", firstTitle, len(newPending)), 80)
	}

	if st.notifyFn != nil {
		st.notifyFn("AgentFlow 团队接力", subtitle, body, "relay", map[string]string{
			"subtab": "received",
			"status": "pending",
		})
	} else {
		s.sendDesktopNotification("AgentFlow 团队接力", subtitle, body, "relay", map[string]string{
			"subtab": "received",
			"status": "pending",
		})
	}

	s.Broadcast("relay_received", map[string]any{
		"unacknowledged_count": res.UnacknowledgedCount,
		"new_count":            len(newPending),
		"latest_title":         firstTitle,
		"latest_from":          firstFrom,
	})
}

func truncateNotifyBody(raw string, maxRunes int) string {
	collapsed := strings.Join(strings.Fields(strings.TrimSpace(raw)), " ")
	if collapsed == "" {
		return ""
	}
	if maxRunes <= 0 || utf8.RuneCountInString(collapsed) <= maxRunes {
		return collapsed
	}
	runes := []rune(collapsed)
	if maxRunes <= 1 {
		return string(runes[:maxRunes])
	}
	return string(runes[:maxRunes-1]) + "…"
}
