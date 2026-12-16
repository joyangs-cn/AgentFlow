# WorkBuddy / CodeBuddy 适配器 (`model-reporter`)

[English](./README.md) | **简体中文**

面向 **WorkBuddy / CodeBuddy** 与 **AgentFlow** 集成的原生插件包与 Hook 配置。

## 包含文件

- `.codebuddy-plugin/plugin.json`：CodeBuddy 插件清单
- `hooks/hooks.json`：`UserPromptSubmit`、`Stop` 与 `SessionEnd` Hook 配置

## 安装方式

### 方式一：自动无损合并（推荐）

```bash
agent-flow install --targets workbuddy
```

该命令会将 `UserPromptSubmit`、`Stop` 与 `SessionEnd` Hook 合并至 `~/.codebuddy/settings.json`（修改已有文件前会先创建 `~/.codebuddy/settings.json.bak` 备份）。

### 方式二：作为原生插件包加载

确保 `agent-flow` 已加入 `PATH`，然后将 `adapters/workbuddy/` 目录作为 CodeBuddy 插件分发或加载即可。

## Hook 行为说明

- 处理 `UserPromptSubmit`、`Stop` 与 `SessionEnd` 事件。
- 记录提示词前会自动剥离 `<system-reminder>...</system-reminder>` 块，在可用时读取 transcript 用量，并向 stdout 返回 `{}`。
