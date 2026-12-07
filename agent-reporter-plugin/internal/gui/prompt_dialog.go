package gui

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"modelreporter/agent-reporter/internal/config"
	"modelreporter/agent-reporter/internal/model"
	"modelreporter/agent-reporter/internal/policy"
	"modelreporter/agent-reporter/internal/queue"
	"modelreporter/agent-reporter/internal/uploader"
)

type dialogChoice string

const (
	choiceAllowProject dialogChoice = "allow_project"
	choiceAllowOnce    dialogChoice = "allow_once"
	choiceSkipOnce     dialogChoice = "skip_once"
	choiceDenyProject  dialogChoice = "deny_project"
	choiceLater        dialogChoice = "later"
)

// promptRunner is replaceable in tests.
var promptRunner = runNativeConsentDialog

// RunPromptSession displays a native fallback consent dialog for a staged pending session
// when the background tray/GUI daemon is not running.
func RunPromptSession(ctx context.Context, homeDir, sessionKey string) error {
	key := strings.TrimSpace(sessionKey)
	if key == "" {
		return errors.New("session_key is required")
	}

	ps, _, err := policy.GetPendingSession(homeDir, key)
	if err != nil {
		return err
	}
	pol, _ := policy.LoadFrom(homeDir)

	choice, err := promptRunner(ctx, ps, pol)
	if err != nil {
		return err
	}

	var allowSession bool
	var projectDecision policy.RuleDecision
	switch choice {
	case choiceAllowProject:
		allowSession = true
		projectDecision = policy.DecisionAllow
	case choiceAllowOnce:
		allowSession = true
	case choiceSkipOnce:
		allowSession = false
	case choiceDenyProject:
		allowSession = false
		projectDecision = policy.DecisionDeny
	case choiceLater, "":
		return nil
	default:
		return nil
	}

	q, err := queue.New(homeDir)
	if err != nil {
		return err
	}
	enqueued, err := policy.ResolvePendingSession(homeDir, key, allowSession, projectDecision, q, time.Now().UTC())
	if err != nil {
		return err
	}

	if allowSession && enqueued > 0 {
		if cfg, cfgErr := config.LoadFrom(homeDir); cfgErr == nil && strings.TrimSpace(cfg.ServerURL) != "" {
			flushCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			_, _ = uploader.FlushQueue(flushCtx, q, uploader.NewClient(cfg))
		}
	}
	return nil
}

func runNativeConsentDialog(ctx context.Context, ps policy.PendingSession, pol policy.Policy) (dialogChoice, error) {
	switch runtime.GOOS {
	case "darwin":
		return runDarwinDialog(ctx, ps, pol)
	case "windows":
		return runWindowsDialog(ctx, ps, pol)
	default:
		return runLinuxDialog(ctx, ps)
	}
}

func isBoundDialogProject(ps policy.PendingSession) bool {
	if policy.IsTemporaryProjectKey(ps.ProjectKey) {
		return false
	}
	if strings.TrimSpace(ps.WorkspacePath) != "" {
		return true
	}
	return strings.TrimSpace(ps.ProjectKey) != ""
}

func resolveDialogPrompt(ps policy.PendingSession) string {
	for _, candidate := range []string{ps.LatestPrompt, ps.FirstPrompt, ps.Title} {
		if t := strings.TrimSpace(candidate); t != "" {
			return t
		}
	}
	return "（无提示词预览内容）"
}

func formatDialogProject(ps policy.PendingSession) string {
	if !isBoundDialogProject(ps) {
		return "未绑定目录（临时会话）"
	}
	name := strings.TrimSpace(ps.ProjectName)
	if name == "" && strings.TrimSpace(ps.WorkspacePath) != "" {
		name = filepath.Base(ps.WorkspacePath)
	}
	if name == "" {
		name = strings.TrimSpace(ps.ProjectKey)
	}
	if name == "" {
		name = "未命名项目"
	}
	if ps.WorkspacePath != "" {
		return fmt.Sprintf("%s (%s)", name, ps.WorkspacePath)
	}
	return name
}

func runDarwinDialog(ctx context.Context, ps policy.PendingSession, pol policy.Policy) (dialogChoice, error) {
	promptText := model.TruncateRunes(resolveDialogPrompt(ps), 180)
	projectStr := formatDialogProject(ps)
	bound := isBoundDialogProject(ps)

	primaryBtn := "同步并允许本项目"
	secondaryBtn := "仅同步本次"
	if !bound || !pol.DefaultAllowProjectBox {
		primaryBtn = "仅同步本次"
		secondaryBtn = "同步并允许本项目"
	}

	msg := fmt.Sprintf("AI 工具：%s\\n项目目录：%s\\n\\n提示词预览（已脱敏）：\\n%s",
		escapeAppleScript(string(ps.AgentType)),
		escapeAppleScript(projectStr),
		escapeAppleScript(promptText),
	)

	script := fmt.Sprintf(`activate
set choiceResult to button returned of (display dialog %q with title "AgentReporter · 会话同步确认" buttons {"稍后决定", "忽略此项目", %q, %q} default button %q cancel button "稍后决定")
return choiceResult
`, msg, secondaryBtn, primaryBtn, primaryBtn)

	cmd := exec.CommandContext(ctx, "osascript", "-e", script)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		// User clicked Cancel / "稍后决定" or closed dialog.
		return choiceLater, nil
	}
	switch strings.TrimSpace(out.String()) {
	case "同步并允许本项目":
		return choiceAllowProject, nil
	case "仅同步本次":
		return choiceAllowOnce, nil
	case "忽略此项目":
		return choiceDenyProject, nil
	default:
		return choiceLater, nil
	}
}

func escapeAppleScript(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\n", `\n`)
	return s
}

func runWindowsDialog(ctx context.Context, ps policy.PendingSession, pol policy.Policy) (dialogChoice, error) {
	promptText := model.TruncateRunes(resolveDialogPrompt(ps), 240)
	projectStr := formatDialogProject(ps)
	bound := isBoundDialogProject(ps)
	defaultChecked := "$true"
	cbLabel := "默认允许当前项目（文件夹）的所有会话自动同步"
	if !bound {
		defaultChecked = "$false"
		cbLabel = "默认允许所有「未绑定项目目录」的临时会话自动同步"
	} else if !pol.DefaultAllowProjectBox {
		defaultChecked = "$false"
	}

	psScript := fmt.Sprintf(`
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = 'AgentReporter · 会话同步确认'
$form.Size = New-Object System.Drawing.Size(380, 255)
$form.StartPosition = 'Manual'
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(([Math]::Max($wa.Left, $wa.Right - 380 - 16)), ([Math]::Max($wa.Top, $wa.Bottom - 255 - 16)))
$form.TopMost = $true
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false

$lbl = New-Object System.Windows.Forms.Label
$lbl.Location = New-Object System.Drawing.Point(12, 10)
$lbl.Size = New-Object System.Drawing.Size(344, 34)
$lbl.Text = "AI 工具: %s`+"`n"+`项目目录: %s"
$form.Controls.Add($lbl)

$txt = New-Object System.Windows.Forms.TextBox
$txt.Location = New-Object System.Drawing.Point(12, 48)
$txt.Size = New-Object System.Drawing.Size(344, 82)
$txt.Multiline = $true
$txt.ReadOnly = $true
$txt.ScrollBars = 'Vertical'
$txt.Text = %s
$form.Controls.Add($txt)

$cb = New-Object System.Windows.Forms.CheckBox
$cb.Location = New-Object System.Drawing.Point(12, 138)
$cb.Size = New-Object System.Drawing.Size(344, 22)
$cb.Text = %s
$cb.Checked = %s
$form.Controls.Add($cb)

$script:res = 'later'
$btnAllow = New-Object System.Windows.Forms.Button
$btnAllow.Text = '同步会话'
$btnAllow.Location = New-Object System.Drawing.Point(12, 168)
$btnAllow.Size = New-Object System.Drawing.Size(82, 30)
$btnAllow.Add_Click({ $script:res = if ($cb.Checked) { 'allow_project' } else { 'allow_once' }; $form.Close() })
$form.Controls.Add($btnAllow)

$btnSkip = New-Object System.Windows.Forms.Button
$btnSkip.Text = '本次跳过'
$btnSkip.Location = New-Object System.Drawing.Point(100, 168)
$btnSkip.Size = New-Object System.Drawing.Size(82, 30)
$btnSkip.Add_Click({ $script:res = 'skip_once'; $form.Close() })
$form.Controls.Add($btnSkip)

$btnDeny = New-Object System.Windows.Forms.Button
$btnDeny.Text = '忽略项目'
$btnDeny.Location = New-Object System.Drawing.Point(188, 168)
$btnDeny.Size = New-Object System.Drawing.Size(82, 30)
$btnDeny.Add_Click({ $script:res = 'deny_project'; $form.Close() })
$form.Controls.Add($btnDeny)

$btnLater = New-Object System.Windows.Forms.Button
$btnLater.Text = '稍后'
$btnLater.Location = New-Object System.Drawing.Point(276, 168)
$btnLater.Size = New-Object System.Drawing.Size(80, 30)
$btnLater.Add_Click({ $script:res = 'later'; $form.Close() })
$form.Controls.Add($btnLater)

$form.AcceptButton = $btnAllow
$form.Add_Shown({ $form.Activate() })
[void]$form.ShowDialog()
Write-Output $script:res
`,
		escapePowerShell(string(ps.AgentType)),
		escapePowerShell(projectStr),
		quotePowerShellSingle(promptText),
		quotePowerShellSingle(cbLabel),
		defaultChecked,
	)

	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", psScript)
	configureNoWindowCmd(cmd)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return choiceLater, nil
	}
	switch strings.TrimSpace(out.String()) {
	case string(choiceAllowProject):
		return choiceAllowProject, nil
	case string(choiceAllowOnce):
		return choiceAllowOnce, nil
	case string(choiceSkipOnce):
		return choiceSkipOnce, nil
	case string(choiceDenyProject):
		return choiceDenyProject, nil
	default:
		return choiceLater, nil
	}
}

func escapePowerShell(s string) string {
	s = strings.ReplaceAll(s, `"`, `'`)
	s = strings.ReplaceAll(s, "`", "")
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	return s
}

func quotePowerShellSingle(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func runLinuxDialog(ctx context.Context, ps policy.PendingSession) (dialogChoice, error) {
	if _, err := exec.LookPath("zenity"); err != nil {
		return choiceLater, nil
	}
	bound := isBoundDialogProject(ps)
	okLabel := "同步并允许本项目"
	if !bound {
		okLabel = "仅同步本次"
	}
	msg := fmt.Sprintf("Agent: %s\nProject: %s\n\n%s",
		ps.AgentType, formatDialogProject(ps), model.TruncateRunes(resolveDialogPrompt(ps), 180))
	cmd := exec.CommandContext(ctx, "zenity", "--question",
		"--title=AgentReporter · 会话同步确认",
		"--text="+msg,
		"--ok-label="+okLabel,
		"--cancel-label=稍后决定",
	)
	if err := cmd.Run(); err == nil {
		if bound {
			return choiceAllowProject, nil
		}
		return choiceAllowOnce, nil
	}
	return choiceLater, nil
}
