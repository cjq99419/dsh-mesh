---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-26-harness-permission-change-source

[English](2026-12-26-harness-permission-change-source.md) | 中文

## 概述

新增 `harness-permission-change` 消息来源种类，供外部引擎运行时在重启 Antigravity 以应用权限预设变更后，写入自动续跑消息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-harness-permission-change-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-26-mesh-acp-instructions"
    after: "50d87730898277e890440e7f7e6b397ec453eee44c7b3bc14f4a322e035b4a8f"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-26-mesh-acp-instructions"
    after: "bc54a7ae7de723af72fb7a014e4f7ff77cb8b3e4389871a74ddb91f3d5dc7ea5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-26-mesh-acp-instructions"
    after: "04aff5e7dfdb70e0f636893004ef6412b39162640f962b402e7cacfe0897c64b"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-26-mesh-acp-instructions"
    after: "3e711ae70db994b5530983ff57ee15ecd13807775db56fb7daed2dcef3d14e62"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有记录仍然有效；没有现有变体发生变化。MessageSource 可扩展合并，所有读取器对未知种类直接回退：模型请求重建将其保留为用户输入，旧读取器保留内容但不解释归属。该种类只承载归属信息，不提出校验、回放或权限要求，因此新读取器可以直接读取所有旧日志。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/harness/acp-client/tests/client.spec.ts packages/harness/runtime/tests/driver-runtime.spec.ts packages/harness/runtime/tests/layer1-acp-factory-integration.spec.ts：54 个测试通过，其中包括触发续跑消息的轮次内权限变更测试。

<a id="dev-note"></a>
## 开发备注

无。
