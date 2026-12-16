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

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/model"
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

// ErrAuthCodeConsumed indicates a short-lived exchange code was already consumed.
var ErrAuthCodeConsumed = errors.New("auth code consumed")

type authCodeConsumedError struct {
	msg string
}

func (e *authCodeConsumedError) Error() string {
	if strings.TrimSpace(e.msg) != "" {
		return e.msg
	}
	return i18n.Pick("该授权码已被使用", "authorization code was already used")
}

func (e *authCodeConsumedError) Unwrap() error {
	return ErrAuthCodeConsumed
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
		return Result{}, fmt.Errorf(i18n.Pick("连接服务端失败 %s: %w", "contact server %s: %w"), serverURL, err)
	}
	startBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return Result{}, fmt.Errorf(i18n.Pick("发起登录失败 (%d): %s", "start login failed (%d): %s"), resp.StatusCode, strings.TrimSpace(string(startBody)))
	}

	var started startResponse
	if err := json.Unmarshal(startBody, &started); err != nil {
		return Result{}, fmt.Errorf(i18n.Pick("解析登录启动响应失败: %w", "decode login start response: %w"), err)
	}
	if started.RequestID == "" || started.PollSecret == "" || started.AuthorizeURL == "" {
		return Result{}, errors.New(i18n.Pick("服务端返回的登录会话信息不完整", "server returned incomplete login session"))
	}

	fmt.Fprintf(out, "%s\n", i18n.Pick("正在打开浏览器进行 AgentFlow 登录...", "Opening browser for AgentFlow login..."))
	fmt.Fprintf(out, "%s: %s\n", i18n.Pick("  授权地址", "  Authorize URL "), started.AuthorizeURL)
	fmt.Fprintf(out, "%s: %s\n", i18n.Pick("  确认码  ", "  Confirm Code  "), started.UserCode)

	if !opts.NoBrowser {
		if err := openFn(started.AuthorizeURL); err != nil {
			fmt.Fprintf(out, i18n.Pick("无法自动打开浏览器（%v），请手动打开上方授权地址。\n", "Could not open browser automatically (%v). Please open the URL above manually.\n"), err)
		}
	} else {
		fmt.Fprintf(out, "%s\n", i18n.Pick("已禁用自动打开浏览器，请手动打开上方授权地址。", "Browser auto-open disabled. Please open the URL above manually."))
	}
	fmt.Fprintf(out, "%s\n", i18n.Pick("等待浏览器确认中...", "Waiting for browser confirmation..."))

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
				return Result{}, errors.New(i18n.Pick("等待浏览器授权确认超时", "login timed out waiting for browser approval"))
			}
			pr, err := pollOnce(ctx, httpClient, serverURL, pollPayload)
			if err != nil {
				continue
			}
			switch pr.Status {
			case "pending":
				continue
			case "approved":
				return mergeAuthConfig(opts.ExistingCfg, serverURL, &pr, started.UserCode)
			case "expired":
				return Result{}, errors.New(i18n.Pick("登录请求已过期，请重新运行 'agent-flow login'", "login request expired; please run 'agent-flow login' again"))
			case "consumed":
				return Result{}, errors.New(i18n.Pick("该登录请求已被使用", "login request was already consumed"))
			default:
				if pr.Error != "" {
					return Result{}, errors.New(pr.Error)
				}
				return Result{}, fmt.Errorf(i18n.Pick("未知的登录状态: %s", "unexpected login status: %s"), pr.Status)
			}
		}
	}
}

func mergeAuthConfig(existing config.Config, fallbackServerURL string, pr *pollResponse, userCode string) (Result, error) {
	if pr == nil || pr.Config == nil || strings.TrimSpace(pr.Config.APIKey) == "" {
		return Result{}, errors.New(i18n.Pick("服务端已批准登录但未返回 api_key", "server approved login without an api_key"))
	}
	merged := existing
	merged.ServerURL = strings.TrimRight(strings.TrimSpace(pr.Config.ServerURL), "/")
	if merged.ServerURL == "" {
		merged.ServerURL = fallbackServerURL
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
		UserCode:       userCode,
	}, nil
}

// ExchangeCode redeems a one-time browser authorization code via POST /api/auth/cli/exchange.
func ExchangeCode(ctx context.Context, serverURL string, existing config.Config, code string, httpClient *http.Client) (Result, error) {
	resolvedURL := strings.TrimRight(strings.TrimSpace(serverURL), "/")
	if resolvedURL == "" {
		resolvedURL = strings.TrimRight(strings.TrimSpace(existing.ServerURL), "/")
	}
	if resolvedURL == "" {
		resolvedURL = config.DefaultServerURL
	}
	cleanCode := strings.TrimSpace(code)
	if cleanCode == "" {
		return Result{}, errors.New(i18n.Pick("请输入网页授权码", "please enter the web authorization code"))
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 15 * time.Second}
	}

	reqBody, err := json.Marshal(map[string]string{"exchange_code": cleanCode})
	if err != nil {
		return Result{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, resolvedURL+"/api/auth/cli/exchange", bytes.NewReader(reqBody))
	if err != nil {
		return Result{}, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := httpClient.Do(req)
	if err != nil {
		return Result{}, fmt.Errorf(i18n.Pick("连接服务端失败 (%s): %w", "failed to connect to server (%s): %w"), resolvedURL, err)
	}
	rawBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()

	var pr pollResponse
	if len(bytes.TrimSpace(rawBody)) > 0 {
		_ = json.Unmarshal(rawBody, &pr)
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 && pr.Status == "approved" {
		return mergeAuthConfig(existing, resolvedURL, &pr, "")
	}
	if pr.Status == "consumed" || resp.StatusCode == http.StatusConflict {
		msg := strings.TrimSpace(pr.Error)
		return Result{}, &authCodeConsumedError{msg: msg}
	}
	if msg := strings.TrimSpace(pr.Error); msg != "" {
		return Result{}, errors.New(msg)
	}
	return Result{}, fmt.Errorf(i18n.Pick("授权码验证失败 (%d)", "authorization code verification failed (%d)"), resp.StatusCode)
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
