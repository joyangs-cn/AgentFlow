package authcli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"modelreporter/agent-reporter/internal/config"
	"modelreporter/agent-reporter/internal/model"
)

// Options configures the browser-based CLI login flow.
type Options struct {
	ServerURL    string
	ExistingCfg  config.Config
	NoBrowser    bool
	OpenBrowser  func(string) error
	HTTPClient   *http.Client
	Out          io.Writer
	PollInterval time.Duration
	Timeout      time.Duration
}

// Result holds the merged configuration returned after web approval.
type Result struct {
	Config         config.Config
	EnterpriseName string
	UserCode       string
}

type startResponse struct {
	RequestID      string `json:"request_id"`
	PollSecret     string `json:"poll_secret"`
	UserCode       string `json:"user_code"`
	AuthorizeURL   string `json:"authorize_url"`
	ExpiresIn      int    `json:"expires_in"`
	PollIntervalMs int    `json:"poll_interval_ms"`
}

type pollResponse struct {
	Status string `json:"status"`
	Config *struct {
		ServerURL      string         `json:"server_url"`
		APIKey         string         `json:"api_key"`
		Org            string         `json:"org"`
		EnterpriseName string         `json:"enterprise_name"`
		Employee       model.Employee `json:"employee"`
	} `json:"config"`
	Error string `json:"error"`
}

// Login initiates a CLI web authorization request, opens the browser, and polls for approval.
func Login(ctx context.Context, opts Options) (Result, error) {
	serverURL := strings.TrimRight(strings.TrimSpace(opts.ServerURL), "/")
	if serverURL == "" {
		serverURL = strings.TrimRight(strings.TrimSpace(opts.ExistingCfg.ServerURL), "/")
	}
	if serverURL == "" {
		serverURL = config.DefaultServerURL
	}

	httpClient := opts.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 15 * time.Second}
	}
	out := opts.Out
	if out == nil {
		out = io.Discard
	}
	openFn := opts.OpenBrowser
	if openFn == nil {
		openFn = OpenSystemBrowser
	}

	startReq, err := http.NewRequestWithContext(ctx, http.MethodPost, serverURL+"/api/auth/cli/start", bytes.NewReader([]byte("{}")))
	if err != nil {
		return Result{}, err
	}
	startReq.Header.Set("Content-Type", "application/json")

	resp, err := httpClient.Do(startReq)
	if err != nil {
		return Result{}, fmt.Errorf("contact server %s: %w", serverURL, err)
	}
	startBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return Result{}, fmt.Errorf("start login failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(startBody)))
	}

	var started startResponse
	if err := json.Unmarshal(startBody, &started); err != nil {
		return Result{}, fmt.Errorf("decode login start response: %w", err)
	}
	if started.RequestID == "" || started.PollSecret == "" || started.AuthorizeURL == "" {
		return Result{}, errors.New("server returned incomplete login session")
	}

	fmt.Fprintf(out, "Opening browser for AgentReporter login...\n")
	fmt.Fprintf(out, "  Authorize URL : %s\n", started.AuthorizeURL)
	fmt.Fprintf(out, "  Confirm Code  : %s\n", started.UserCode)

	if !opts.NoBrowser {
		if err := openFn(started.AuthorizeURL); err != nil {
			fmt.Fprintf(out, "Could not open browser automatically (%v). Please open the URL above manually.\n", err)
		}
	} else {
		fmt.Fprintf(out, "Browser auto-open disabled. Please open the URL above manually.\n")
	}
	fmt.Fprintf(out, "Waiting for browser confirmation...\n")

	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		if started.PollIntervalMs > 0 {
			pollInterval = time.Duration(started.PollIntervalMs) * time.Millisecond
		} else {
			pollInterval = 1500 * time.Millisecond
		}
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		if started.ExpiresIn > 0 {
			timeout = time.Duration(started.ExpiresIn) * time.Second
		} else {
			timeout = 10 * time.Minute
		}
	}

	deadline := time.Now().Add(timeout)
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	pollPayload, _ := json.Marshal(map[string]string{
		"request_id":  started.RequestID,
		"poll_secret": started.PollSecret,
	})

	for {
		select {
		case <-ctx.Done():
			return Result{}, ctx.Err()
		case <-ticker.C:
			if time.Now().After(deadline) {
				return Result{}, errors.New("login timed out waiting for browser approval")
			}
			pr, err := pollOnce(ctx, httpClient, serverURL, pollPayload)
			if err != nil {
				continue
			}
			switch pr.Status {
			case "pending":
				continue
			case "approved":
				if pr.Config == nil || strings.TrimSpace(pr.Config.APIKey) == "" {
					return Result{}, errors.New("server approved login without an api_key")
				}
				merged := opts.ExistingCfg
				merged.ServerURL = strings.TrimRight(strings.TrimSpace(pr.Config.ServerURL), "/")
				if merged.ServerURL == "" {
					merged.ServerURL = serverURL
				}
				merged.APIKey = strings.TrimSpace(pr.Config.APIKey)
				if strings.TrimSpace(pr.Config.Org) != "" {
					merged.Org = strings.TrimSpace(pr.Config.Org)
				}
				if strings.TrimSpace(pr.Config.Employee.ID) != "" {
					merged.Employee.ID = strings.TrimSpace(pr.Config.Employee.ID)
				}
				if strings.TrimSpace(pr.Config.Employee.Name) != "" {
					merged.Employee.Name = strings.TrimSpace(pr.Config.Employee.Name)
				}
				if strings.TrimSpace(pr.Config.Employee.Email) != "" {
					merged.Employee.Email = strings.TrimSpace(pr.Config.Employee.Email)
				}
				if strings.TrimSpace(pr.Config.Employee.Department) != "" {
					merged.Employee.Department = strings.TrimSpace(pr.Config.Employee.Department)
				}
				if merged.Org != "" && merged.Employee.Org == "" {
					merged.Employee.Org = merged.Org
				}
				return Result{
					Config:         merged,
					EnterpriseName: pr.Config.EnterpriseName,
					UserCode:       started.UserCode,
				}, nil
			case "expired":
				return Result{}, errors.New("login request expired; please run 'agent-reporter login' again")
			case "consumed":
				return Result{}, errors.New("login request was already consumed")
			default:
				if pr.Error != "" {
					return Result{}, errors.New(pr.Error)
				}
				return Result{}, fmt.Errorf("unexpected login status: %s", pr.Status)
			}
		}
	}
}

func pollOnce(ctx context.Context, client *http.Client, serverURL string, payload []byte) (pollResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, serverURL+"/api/auth/cli/poll", bytes.NewReader(payload))
	if err != nil {
		return pollResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return pollResponse{}, err
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized {
		return pollResponse{Status: "unauthorized", Error: "unauthorized poll secret"}, nil
	}
	var out pollResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return pollResponse{}, err
	}
	return out, nil
}

// OpenSystemBrowser launches url in the user's default OS browser.
func OpenSystemBrowser(url string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
		configureNoWindowCmd(cmd)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	return cmd.Start()
}
