# Cursor Adapter (`model-reporter`)

**English** | [简体中文](./README.zh-CN.md)

Native hook configuration for **Cursor** integration with **AgentFlow**.

## Included Files

- `hooks.json`: Cursor hooks manifest (`version: 1`) for `beforeSubmitPrompt`, `afterAgentResponse`, and `stop`

## Installation

### Option 1: Automatic Merge (Recommended)

```bash
agent-flow install --targets cursor
```

This merges the hooks into `~/.cursor/hooks.json` while preserving any higher `"version"` field and existing user hooks (creating `~/.cursor/hooks.json.bak` before modifying an existing file).

### Option 2: Per-Project or Manual Setup

Copy `hooks.json` to `~/.cursor/hooks.json` (global) or `<project>/.cursor/hooks.json` (workspace-scoped), ensuring `agent-flow` is on your `PATH` or specifying its absolute path.

## Hook Behavior

- `beforeSubmitPrompt`: returns `{"continue":true}` on stdout so Cursor proceeds with prompt submission.
- `afterAgentResponse` & `stop`: parse payload/transcript usage and return `{}` on stdout immediately after queuing the event.
