# Claude Code Adapter (`model-reporter`)

**English** | [简体中文](./README.zh-CN.md)

Native Claude Code plugin bundle and hook configuration for **AgentFlow**.

## Included Files

- `.claude-plugin/plugin.json`: Claude Code plugin manifest
- `hooks/hooks.json`: Hooks for `UserPromptSubmit` and `Stop`

## Installation

### Option 1: Automatic Merge (Recommended)

Ensure `agent-flow` is initialized (`agent-flow init --server <url>`) and run:

```bash
agent-flow install --targets claude-code
```

This safely merges `UserPromptSubmit` and `Stop` hooks into `~/.claude/settings.json` (creating `~/.claude/settings.json.bak` first if the file already exists).

### Option 2: Load as a Native Claude Code Plugin

Ensure `agent-flow` is available in your `PATH`, then launch Claude Code with `--plugin-dir`:

```bash
claude --plugin-dir /path/to/agent-flow-plugin/adapters/claude-code
```

Or copy this directory into your team plugin marketplace / `~/.claude/plugins/` repository.

## Hook Behavior

- `UserPromptSubmit` and `Stop` invoke `agent-flow hook --agent claude-code --event <Event>`.
- `agent-flow` parses the stdin JSON and incremental `transcript_path` assistant `message.usage` entries, enqueues events locally, spawns a detached `flush`, and prints `{}` to stdout without blocking Claude Code.
