# Antigravity Adapter (`model-reporter`)

**English** | [简体中文](./README.zh-CN.md)

Native hook bundle for **Antigravity** integration with **AgentFlow**.

## Included Files

- `plugin.json`: Plugin metadata manifest
- `hooks.json`: Antigravity hook definitions under the `"model-reporter"` namespace (`PreInvocation` and `Stop` flat arrays)

## Installation

### Option 1: Automatic Merge (Recommended)

```bash
agent-flow install --targets antigravity
```

This adds the `"model-reporter"` section into `~/.gemini/config/hooks.json` while preserving any other plugin hook sections (creating `~/.gemini/config/hooks.json.bak` first if the file already exists).

### Option 2: Manual Setup

Copy the `"model-reporter"` block from `hooks.json` into `~/.gemini/config/hooks.json`, replacing `agent-flow` with the full binary path if it is not on your `PATH`.

## Hook Behavior

- `PreInvocation`: outputs `{}` and records `prompt_submit` when `invocationNum <= 1` or `lastUserInput` changes.
- `Stop`: parses incremental `PLANNER_RESPONSE` (`status == "DONE"`) entries from `transcriptPath`, queues the turn summary and token counts, and outputs `{"decision":"allow"}` so the agent loop completes cleanly.
