---
kind: upgrade-guide
description: "Mesh 外部引擎需要 ACP 适配器，会话控制项按协商结果提供。"
---

# Mesh 外部会话使用 ACP

[English](guide.md) | 中文

## 变更

Claude Code 和 Codex 的可执行文件路径现在指定 ACP 服务器。普通 CLI 无法处理这些请求。Antigravity 需要支持 `acp` 子命令的 `agy`。模型标识、思考级别、权限模式和历史操作取决于连接的服务器。适配器没有归档功能时，归档仅在本地生效。

## 迁移

1. 在**设置 → 智能体引擎**中，清空 Claude Code 和 Codex 的 `executablePath` 以使用随附的适配器，或分别指定 `claude-agent-acp` 和 `codex-acp`。Antigravity 继续使用 `agy` 路径。
2. 重新检测环境并刷新模型，按提示登录。用刷新后列表中的标识替换不再支持的默认值。
3. 在原工作区打开已保存的对话，确认适配器能识别已保存的标识。若无法恢复或分叉，请保留原对话并手动新建会话。Mesh 不会向尚未转为独立副本的导入源发送新消息。
4. 直接使用驱动的调用者请将 `parseAgyModelsOutput` 替换为 `await driver.models()`。构造函数的 `executable` 与设置中的路径含义相同。
