# Cursor 适配器 (`model-reporter`)

[English](./README.md) | **简体中文**

面向 **Cursor** 与 **AgentFlow** 集成的原生 Hook 配置。

## 包含文件

- `hooks.json`：适用于 `beforeSubmitPrompt`、`afterAgentResponse` 与 `stop` 的 Cursor Hook 清单（`version: 1`）

## 安装方式

### 方式一：自动无损合并（推荐）

```bash
agent-flow install --targets cursor
```

该命令会将 Hook 合并写入 `~/.cursor/hooks.json`，同时保留更高的 `"version"` 字段与既有用户 Hook（修改已有文件前会先创建 `~/.cursor/hooks.json.bak` 备份）。

### 方式二：按项目或手动配置

将 `hooks.json` 复制到 `~/.cursor/hooks.json`（全局）或 `<project>/.cursor/hooks.json`（工作区作用域），并确保 `agent-flow` 已加入 `PATH` 或在配置中指定其绝对路径。

## Hook 行为说明

- `beforeSubmitPrompt`：向 stdout 返回 `{"continue":true}`，以确保 Cursor 正常继续提交提示词。
- `afterAgentResponse` 与 `stop`：解析载荷/transcript 中的用量并在事件入队后立即向 stdout 返回 `{}`。
