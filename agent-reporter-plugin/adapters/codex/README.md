# Codex Adapter (`model-reporter`)

Native hook bundle for **OpenAI Codex CLI** integration with **ModelReporter**.

## Included Files

- `plugin.json`: Plugin metadata manifest
- `hooks.json`: Codex hook definitions for `UserPromptSubmit` and `Stop`

## Installation

### Option 1: Automatic Merge (Recommended)

```bash
agent-reporter install --targets codex
```

This merges the hooks into `~/.codex/hooks.json` while preserving all existing user hooks (creating `~/.codex/hooks.json.bak` before modifying an existing file).

### Option 2: Manual Setup

1. Ensure `agent-reporter` is on your `PATH` (or replace `agent-reporter` in `hooks.json` with the full binary path).
2. Merge the `hooks` entries from `hooks.json` into `~/.codex/hooks.json`.

## Hook Behavior

- `UserPromptSubmit` and `Stop` invoke `agent-reporter hook --agent codex --event <Event>`.
- Incremental token usage is computed from Codex transcript `token_count` events (`info.last_token_usage` or delta against `info.total_token_usage`) so cumulative totals are never double-counted.
- Returns `{}` on stdout immediately after queuing the event.
