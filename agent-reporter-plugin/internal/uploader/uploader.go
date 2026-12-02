package uploader

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"modelreporter/agent-reporter/internal/config"
	"modelreporter/agent-reporter/internal/model"
	"modelreporter/agent-reporter/internal/queue"
)

const (
	defaultBatchSize = 50
	defaultTimeout   = 10 * time.Second
	eventsBatchPath  = "/api/v1/events/batch"
)

// ErrNoServerURL indicates that server_url is not configured yet.
var ErrNoServerURL = errors.New("server_url is not configured")

// FlushResult summarizes the outcome of a queue flush pass.
type FlushResult struct {
	Sent          int
	Remaining     int
	LockedByOther bool
}

// Client uploads event batches to the ModelReporter backend.
type Client struct {
	ServerURL  string
	APIKey     string
	HTTPClient *http.Client
	BatchSize  int
}

// NewClient constructs an uploader Client from config.
func NewClient(cfg config.Config) *Client {
	return &Client{
		ServerURL: strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/"),
		APIKey:    strings.TrimSpace(cfg.APIKey),
		HTTPClient: &http.Client{
			Timeout: defaultTimeout,
		},
		BatchSize: defaultBatchSize,
	}
}

// UploadBatch sends a single batch of events to POST /api/v1/events/batch.
func (c *Client) UploadBatch(ctx context.Context, events []model.Event) error {
	if len(events) == 0 {
		return nil
	}
	if strings.TrimSpace(c.ServerURL) == "" {
		return ErrNoServerURL
	}

	body, err := json.Marshal(model.BatchRequest{Events: events})
	if err != nil {
		return err
	}

	endpoint := strings.TrimRight(c.ServerURL, "/") + eventsBatchPath
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}

	httpClient := c.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: defaultTimeout}
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("upload failed: status %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}

// FlushQueue acquires the queue file lock and uploads queued events in batches.
// Uploaded queue files are deleted; failed batches remain on disk for retry.
func FlushQueue(ctx context.Context, q *queue.Queue, client *Client) (FlushResult, error) {
	var res FlushResult
	unlock, acquired, err := q.TryLock()
	if err != nil {
		return res, err
	}
	if !acquired {
		res.LockedByOther = true
		return res, nil
	}
	defer unlock()

	items, err := q.List()
	if err != nil {
		return res, err
	}
	res.Remaining = len(items)
	if len(items) == 0 {
		return res, nil
	}
	if strings.TrimSpace(client.ServerURL) == "" {
		return res, ErrNoServerURL
	}

	batchSize := client.BatchSize
	if batchSize <= 0 {
		batchSize = defaultBatchSize
	}

	for i := 0; i < len(items); i += batchSize {
		end := min(i+batchSize, len(items))
		chunk := items[i:end]

		events := make([]model.Event, len(chunk))
		paths := make([]string, len(chunk))
		for idx, item := range chunk {
			events[idx] = item.Event
			paths[idx] = item.Path
		}

		if err := client.UploadBatch(ctx, events); err != nil {
			return res, err
		}
		if err := q.Remove(paths); err != nil {
			return res, err
		}
		res.Sent += len(chunk)
		res.Remaining -= len(chunk)
	}

	return res, nil
}
