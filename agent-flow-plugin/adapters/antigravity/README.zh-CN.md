# Antigravity 适配器 (`model-reporter`)

[English](./README.md) | **简体中文**

面向 **Antigravity** 与 **AgentFlow** 集成的原生 Hook 插件包。

## 包含文件

- `plugin.json`：插件元数据清单
- `hooks.json`：位于 `"model-reporter"` 命名空间下的 Antigravity Hook 定义（`PreInvocation` 与 `Stop` 扁平数组）

## 安装方式

### 方式一：自动无损合并（推荐）

```bash
agent-flow install --targets antigravity
```

该命令会将 `"model-reporter"` 配置段合并写入 `~/.gemini/config/hooks.json`，并完整保留其他插件的 Hook 配置（若文件已存在，会先创建 `~/.gemini/config/hooks.json.bak` 备份）。

### 方式二：手动配置

将 `hooks.json` 中的 `"model-reporter"` 配置块复制到 `~/.gemini/config/hooks.json` 中；若 `agent-flow` 不在 `PATH` 中，请将其替换为二进制文件的完整路径。

## Hook 行为说明

- `PreInvocation`：输出 `{}`，并在 `invocationNum <= 1` 或 `lastUserInput` 发生变化时记录 `prompt_submit`。
- `Stop`：从 `transcriptPath` 中增量解析 `PLANNER_RESPONSE`（`status == "DONE"`）记录，将本轮工作摘要与 Token 计数加入本地队列，并输出 `{"decision":"allow"}` 以保证智能体循环正常结束。
