# Claude Code 适配器 (`model-reporter`)

[English](./README.md) | **简体中文**

面向 **Claude Code** 与 **AgentFlow** 集成的原生插件包与 Hook 配置。

## 包含文件

- `.claude-plugin/plugin.json`：Claude Code 插件清单
- `hooks/hooks.json`：`UserPromptSubmit` 与 `Stop` Hook 配置

## 安装方式

### 方式一：自动无损合并（推荐）

请先完成 `agent-flow` 初始化（`agent-flow init --server <url>`），然后执行：

```bash
agent-flow install --targets claude-code
```

该命令会安全地将 `UserPromptSubmit` 与 `Stop` Hook 合并至 `~/.claude/settings.json`（若文件已存在，会先创建 `~/.claude/settings.json.bak` 备份）。

### 方式二：作为原生 Claude Code 插件加载

确保 `agent-flow` 已加入 `PATH`，然后使用 `--plugin-dir` 启动 Claude Code：

```bash
claude --plugin-dir /path/to/agent-flow-plugin/adapters/claude-code
```

或将本目录复制到团队插件市场 / `~/.claude/plugins/` 仓库中。

## Hook 行为说明

- `UserPromptSubmit` 与 `Stop` 会调用 `agent-flow hook --agent claude-code --event <Event>`。
- `agent-flow` 解析 stdin JSON 以及 `transcript_path` 中的增量 assistant `message.usage` 记录，将事件写入本地队列、派生后台分离 `flush` 进程，并立即向 stdout 输出 `{}`，不会阻塞 Claude Code。
