---
description: "通过 ACP v1 标准输入输出运行 Mesh 外部会话。"
kind: "package-library"
---

# @deepseek-ai/dsh-harness-acp-client

[English](README.md) | 中文

## 概述

通过 ACP v1 标准输入输出运行 Mesh 外部会话。Claude Code、Codex 和 Antigravity 共用 `AcpDriver`。每个活跃会话独占一个子进程。探测和历史请求使用独立进程。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

调用 `diagnose()` 查看版本、认证状态和缺失功能。`models()` 优先读取 `session/options`，缺少此能力时会短暂打开会话。客户端选择服务端列出的模型，再检查更新后的思考级别。不支持的权限模式、附件或指令会在提交提示前触发错误。

在 Mesh 中归档或恢复由 Mesh 创建的会话时，如果适配器支持，客户端会同步更新原生会话。客户端优先使用标准 ACP 归档方法。对于 Codex 和 Claude Code，客户端还会协商 AIR 的 `sessionIndex` 扩展，适配器声明支持 `sessionArchive` 后可使用 `_session/archive` 或 `_session/unarchive`。归档或恢复导入的副本不会改变原始会话。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节</summary>

[连接](src/connection.ts) 使用 `@agentclientprotocol/sdk/unstable` 协商能力，并在取消超时后关闭进程。[会话](src/session.ts) 为新建和恢复的会话提供工作目录、MCP 服务器和追加指令。[回合](src/turn.ts) 处理通过身份筛选的更新、权限请求和表单问答。读取历史时优先使用已声明的 `_session/read`，否则使用 `session/load`。

[包入口](src/index.ts)

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[引擎相关包](../README.zh.md)

[Mesh 迁移指南](../../../docs/upgrade-guide/v0.3.0-rc.1/mesh-acp/guide.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

### 会话输入

#### 模型看到的内容

`session/prompt` 携带用户文本和支持的附件。建立会话时，Mesh 提供追加指令和会话专属的 `dshm` 工具。

#### Token 影响

Token 数量取决于提交的内容和所选模型。

#### KV 缓存影响

外部智能体决定是否跨轮次复用前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 客户端支持文本和选择表单。无法接受 URL 请求或不支持的字段。远端归档需要 ACP 归档能力。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作说明</summary>

无。

</details>
