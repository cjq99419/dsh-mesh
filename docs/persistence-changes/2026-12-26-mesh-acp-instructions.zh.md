---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-26-mesh-acp-instructions

[English](2026-12-26-mesh-acp-instructions.md) | 中文

## 概述

Mesh 用来源为 harness-instructions 的开发者消息记录发给 ACP Agent 的指令。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-mesh-acp-instructions
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "4509e99abf47121f2f954381c06872cbf90accdb1c222897e73bd8cc81080762"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "3ec9ea56531d0724e4a7137d80e0a4e560ff71511c0b2d10c975d2430bd6947a"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "66c12bde202b9476d3a8a0d57464ffa7854b8c9b76d145608312add71f011088"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "e486ca18cbbe757d04ccc38279b7506558512d38f68f9e81a162a769dbc874a8"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

新版读取器接受所有既有的 V4 消息来源。旧版 V4 读取器保留开发者角色、文本和 catalog 展示形式，对可扩展的 MessageSourceMap 中不认识的来源按通用逻辑处理。既有来源的含义不变。收件箱、用户消息和标题请求的结构也引用了同一来源类型。

<a id="verification"></a>
## 验证

apps/web/tests/harness-acp.snapshot.ts 的 Web 快照已通过，覆盖携带指令的 V4 开发者消息。harness 的 84 个测试全部通过，包含历史记录和会话恢复用例。

<a id="dev-note"></a>
## 开发备注

无。
