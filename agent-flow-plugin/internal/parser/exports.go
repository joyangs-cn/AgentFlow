package parser

import (
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
)

// FinalizeEvent constructs a normalized, redacted, project-enriched Event.
func FinalizeEvent(
	agent model.AgentType,
	hookEvent model.HookEvent,
	sessionID string,
	turnID string,
	workspacePath string,
	modelName string,
	prompt string,
	response string,
	tokens model.TokenUsage,
	toolsUsed []string,
	filesTouched []string,
	durationMs int64,
	status string,
	rawMeta map[string]any,
	cfg config.Config,
	now time.Time,
) *model.Event {
	return finalizeEvent(
		agent, hookEvent, sessionID, turnID, workspacePath, modelName,
		prompt, response, tokens, toolsUsed, filesTouched, durationMs, status, rawMeta, cfg, now,
	)
}

// FinalizeEventWithProject constructs a normalized, redacted Event using preResolvedProject when non-nil.
func FinalizeEventWithProject(
	agent model.AgentType,
	hookEvent model.HookEvent,
	sessionID string,
	turnID string,
	workspacePath string,
	modelName string,
	prompt string,
	response string,
	tokens model.TokenUsage,
	toolsUsed []string,
	filesTouched []string,
	durationMs int64,
	status string,
	rawMeta map[string]any,
	cfg config.Config,
	now time.Time,
	preResolvedProject *model.Project,
) *model.Event {
	return finalizeEventWithProject(
		agent, hookEvent, sessionID, turnID, workspacePath, modelName,
		prompt, response, tokens, toolsUsed, filesTouched, durationMs, status, rawMeta, cfg, now, preResolvedProject,
	)
}

func StateKey(sessionID, transcriptPath string) string {
	return stateKey(sessionID, transcriptPath)
}

func CleanAntigravityPrompt(s string) string {
	return cleanAntigravityPrompt(s)
}

func CleanWorkBuddyPrompt(s string) string {
	return cleanWorkBuddyPrompt(s)
}

func ExtractUsage(m map[string]any) model.TokenUsage {
	return extractUsage(m)
}

func HasAnyToken(u model.TokenUsage) bool {
	return hasAnyToken(u)
}

func TokensEqual(a, b model.TokenUsage) bool {
	return tokensEqual(a, b)
}

func DiffTokenUsage(cur, prev model.TokenUsage) model.TokenUsage {
	return diffTokenUsage(cur, prev)
}

func ExtractAnthropicContentText(content any) string {
	return extractAnthropicContentText(content)
}

func ExtractAnthropicAssistantContent(content any) (string, []string, []string) {
	return extractAnthropicAssistantContent(content)
}

func ExtractAntigravityToolCalls(v any, tools *[]string, files *[]string) {
	extractAntigravityToolCalls(v, tools, files)
}

func ExtractCodexMessageText(content any) string {
	return extractCodexMessageText(content)
}

func ExtractFilesFromValue(v any, files *[]string) {
	extractFilesFromValue(v, files)
}

func FirstStr(m map[string]any, keys ...string) string {
	return firstStr(m, keys...)
}

func FirstSliceStr(m map[string]any, keys ...string) []string {
	return firstSliceStr(m, keys...)
}

func MapVal(m map[string]any, keys ...string) map[string]any {
	return mapVal(m, keys...)
}

func AddUnique(dst *[]string, item string) {
	addUnique(dst, item)
}

func Int64Val(v any) (int64, bool) {
	return int64Val(v)
}

func AddWorkBuddyProviderUsage(pd map[string]any, seenMsgIDs map[string]bool, dst *model.TokenUsage) {
	addWorkBuddyProviderUsage(pd, seenMsgIDs, dst)
}

func CleanClaudePrompt(s string) string {
	return cleanClaudePrompt(s)
}

func AddClaudeMessageUsage(msgID string, u model.TokenUsage, byID map[string]model.TokenUsage, anon *model.TokenUsage) {
	addClaudeMessageUsage(msgID, u, byID, anon)
}

func SumClaudeMessageUsage(byID map[string]model.TokenUsage, anon model.TokenUsage) model.TokenUsage {
	return sumClaudeMessageUsage(byID, anon)
}

func IsCodexInjectedBoilerplate(text string) bool {
	return isCodexInjectedBoilerplate(text)
}
