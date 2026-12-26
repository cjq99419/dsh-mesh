---
description: "通过同一套 API 操作外部会话。"
kind: "package-library"
---

# @deepseek-ai/dsh-harness-interface

[English](README.md) | 中文

## 概述

通过同一套 API 操作外部会话。实现 `HarnessDriver` 提供模型目录、新建和恢复会话。消费异步事件流，直到收到终止事件。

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

每轮调用 `HarnessSession.send`。向 `approve` 传回原始请求和选项标识。即使用户还打开着对话框，撤回的请求也会过期。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节</summary>

`HarnessSessionState.driverSessionId` 由驱动管理。运行时持久化它与 DSH 会话的对应关系。可选的历史操作也使用这个标识。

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

`HarnessTurnInput` 携带文本和附件。各驱动决定如何向模型发起请求。

#### Token 影响

Token 数量取决于提交的内容和所选模型。

#### KV 缓存影响

外部智能体决定是否跨轮次复用前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 驱动可以不提供历史操作。调用者必须先检查支持情况，再导入对话。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作说明</summary>

无。

</details>
