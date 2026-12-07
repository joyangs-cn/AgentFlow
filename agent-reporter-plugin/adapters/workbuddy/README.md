# WorkBuddy / CodeBuddy Adapter (`model-reporter`)

Native plugin bundle and hook configuration for **WorkBuddy / CodeBuddy** integration with **AgentReporter**.

## Included Files

- `.codebuddy-plugin/plugin.json`: CodeBuddy plugin manifest
- `hooks/hooks.json`: Hooks for `UserPromptSubmit`, `Stop`, and `SessionEnd`

## Installation

### Option 1: Automatic Merge (Recommended)

```bash
agent-reporter install --targets workbuddy
```

This merges `UserPromptSubmit`, `Stop`, and `SessionEnd` hooks into `~/.codebuddy/settings.json` (creating `~/.codebuddy/settings.json.bak` before modifying an existing file).

### Option 2: Native Plugin Package

Ensure `agent-reporter` is on your `PATH`, then distribute or load the `adapters/workbuddy/` directory as a CodeBuddy plugin.

## Hook Behavior

- Handles `UserPromptSubmit`, `Stop`, and `SessionEnd` events.
- Strips `<system-reminder>...</system-reminder>` blocks before recording prompts, reads transcript usage when available, and returns `{}` on stdout.
