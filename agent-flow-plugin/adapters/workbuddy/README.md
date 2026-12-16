# WorkBuddy / CodeBuddy Adapter (`model-reporter`)

**English** | [简体中文](./README.zh-CN.md)

Native plugin bundle and hook configuration for **WorkBuddy / CodeBuddy** integration with **AgentFlow**.

## Included Files

- `.codebuddy-plugin/plugin.json`: CodeBuddy plugin manifest
- `hooks/hooks.json`: Hooks for `UserPromptSubmit`, `Stop`, and `SessionEnd`

## Installation

### Option 1: Automatic Merge (Recommended)

```bash
agent-flow install --targets workbuddy
```

This merges `UserPromptSubmit`, `Stop`, and `SessionEnd` hooks into `~/.codebuddy/settings.json` (creating `~/.codebuddy/settings.json.bak` before modifying an existing file).

### Option 2: Native Plugin Package

Ensure `agent-flow` is on your `PATH`, then distribute or load the `adapters/workbuddy/` directory as a CodeBuddy plugin.

## Hook Behavior

- Handles `UserPromptSubmit`, `Stop`, and `SessionEnd` events.
- Strips `<system-reminder>...</system-reminder>` blocks before recording prompts, reads transcript usage when available, and returns `{}` on stdout.
