# Codex 适配器 (`model-reporter`)

[English](./README.md) | **简体中文**

面向 **OpenAI Codex CLI** 与 **AgentFlow** 集成的原生 Hook 插件包。

## 包含文件

- `plugin.json`：插件元数据清单
- `hooks.json`：针对 `UserPromptSubmit` 与 `Stop` 的 Codex Hook 定义

## 安装方式

### 方式一：自动无损合并（推荐）

```bash
agent-flow install --targets codex
```

该命令会将 Hook 合并写入 `~/.codex/hooks.json`，并完整保留所有既有用户 Hook（修改已有文件前会先创建 `~/.codex/hooks.json.bak` 备份）。

### 方式二：手动配置

1. 确保 `agent-flow` 已加入 `PATH`（或在 `hooks.json` 中将 `agent-flow` 替换为二进制文件的完整路径）。
2. 将 `hooks.json` 中的 `hooks` 条目合并至 `~/.codex/hooks.json`。

## Hook 行为说明

- `UserPromptSubmit` 与 `Stop` 会调用 `agent-flow hook --agent codex --event <Event>`。
- 增量 Token 用量基于 Codex transcript 中的 `token_count` 事件计算（优先读取 `info.last_token_usage` 或计算与 `info.total_token_usage` 的差值），确保累计总量不会被重复统计。
- 事件入队后立即向 stdout 返回 `{}`。
