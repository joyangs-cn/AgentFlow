package gui

import (
	"net/http"
	"strconv"
	"strings"

	"modelreporter/agent-flow/internal/remote"
)

func (s *Server) handleRemoteGlobalSearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	q := r.URL.Query()
	days, _ := strconv.Atoi(strings.TrimSpace(q.Get("days")))
	limit, _ := strconv.Atoi(strings.TrimSpace(q.Get("limit")))
	mineRaw := strings.TrimSpace(q.Get("mine_only"))
	mineOnly := mineRaw == "1" || strings.EqualFold(mineRaw, "true")
	res, err := rc.GlobalSearch(r.Context(), remote.GlobalSearchOptions{
		Query:    q.Get("q"),
		Types:    q.Get("types"),
		Project:  q.Get("project"),
		Employee: q.Get("employee"),
		Agent:    q.Get("agent"),
		Category: q.Get("category"),
		Days:     days,
		Limit:    limit,
		MineOnly: mineOnly,
	})
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRemoteKnowledge(w http.ResponseWriter, r *http.Request) {
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	switch r.Method {
	case http.MethodGet:
		q := r.URL.Query()
		limit, _ := strconv.Atoi(strings.TrimSpace(q.Get("limit")))
		offset, _ := strconv.Atoi(strings.TrimSpace(q.Get("offset")))
		res, lErr := rc.ListKnowledgeNotes(r.Context(), remote.ListKnowledgeOptions{
			Query:    q.Get("q"),
			Project:  q.Get("project"),
			Category: q.Get("category"),
			Tag:      q.Get("tag"),
			Status:   q.Get("status"),
			Limit:    limit,
			Offset:   offset,
		})
		if lErr != nil {
			writeRemoteError(w, lErr)
			return
		}
		writeJSON(w, http.StatusOK, res)

	case http.MethodPost:
		var body remote.CreateKnowledgeRequest
		if dErr := decodeJSONBody(r, &body); dErr != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		note, cErr := rc.CreateKnowledgeNote(r.Context(), body)
		if cErr != nil {
			writeRemoteError(w, cErr)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "note": note})

	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleRemoteKnowledgeDetail(w http.ResponseWriter, r *http.Request) {
	rc, err := s.remoteClient()
	if err != nil {
		writeRemoteError(w, err)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "id is required")
		return
	}

	switch r.Method {
	case http.MethodGet:
		note, gErr := rc.GetKnowledgeNote(r.Context(), id)
		if gErr != nil {
			writeRemoteError(w, gErr)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "note": note})

	case http.MethodPatch:
		var body remote.UpdateKnowledgeRequest
		if dErr := decodeJSONBody(r, &body); dErr != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		note, uErr := rc.UpdateKnowledgeNote(r.Context(), id, body)
		if uErr != nil {
			writeRemoteError(w, uErr)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "note": note})

	case http.MethodDelete:
		hard := r.URL.Query().Get("hard") == "true" || r.URL.Query().Get("hard") == "1"
		if dErr := rc.DeleteKnowledgeNote(r.Context(), id, hard); dErr != nil {
			writeRemoteError(w, dErr)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})

	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}
