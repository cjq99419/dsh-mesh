---
description: "让外部智能体与内置 DSH 循环并行运行。"
kind: "package-group"
---

# harness/ — Mesh 会话

[English](README.md) | 中文

## 概述

让外部智能体与内置 DSH 循环并行运行。运行时连接聊天界面与各驱动。Mesh 负责跨会话协作。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

| 包 | 职责 |
|---|---|
| [`interface`](interface/README.zh.md) | 通过同一套 API 操作外部会话。 |
| [`acp-client`](acp-client/README.zh.md) | 通过 ACP v1 标准输入输出运行 Mesh 外部会话。 |
| [`claude-code`](claude-code/README.zh.md) | 通过 ACP 将 Claude Code 接入 Mesh。 |
| [`codex`](codex/README.zh.md) | 通过 ACP 将 Codex 接入 Mesh。 |
| [`antigravity`](antigravity/README.zh.md) | 通过 ACP 将 Antigravity 接入 Mesh。 |
| [`runtime`](runtime/README.zh.md) | 在网页版和桌面端管理外部对话。 |
| [`mesh`](mesh/README.zh.md) | 在 DSH 与外部会话之间协调任务。 |

<a id="related-documentation"></a>
## 相关文档

[Mesh 会话](../../docs/subsystems/harness.zh.md)

[智能体生命周期](../../docs/subsystems/core.zh.md)

[迁移指南](../../docs/upgrade-guide/v0.3.0-rc.1/mesh-acp/guide.zh.md)

<a id="dev-note"></a>
## 开发备注

运行 `pnpm exec vitest run packages/harness` 检查驱动和任务生命周期。
