---
description: "在 DSH 与外部会话之间协调任务。"
kind: "package-reference"
---

# @deepseek-ai/dsh-harness-mesh

[English](README.md) | 中文

## 概述

在 DSH 与外部会话之间协调任务。可向工作会话派单，或向另一会话交接消息。协调者可以答疑并查看明确上报的结果。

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

本插件**仅适用于 `dsh-mesh`**（需配套同版本 `0.4.0-rc.1` 的 `dsh-mesh` 内核与 `@deepseek-ai/dsh-harness-runtime`，不兼容上游原生 DSH）。Web 配置加载 `@deepseek-ai/dsh-harness-mesh`。用 `dshm guide` 查看可用命令。工作会话通过 `ask` 提问，协调者用 `reply` 回答，工作会话用 `done` 上报结果。内置 Chrome DevTools MCP（`chrome-devtools-mcp@1.9.0`）可在「设置 → DSH Mesh 调度」中为 DSH Standard 及各外部引擎统一开关与配置，默认以无头 Chrome 运行并将实时交互画面嵌入右侧栏 **「Agent 浏览器」** 标签页。当可选的语音输入插件启用时，本客户端插件还会以更高优先级接管 `conversation.input.activity` 插槽，在窗口失焦时保持录音不中断、在页面隐藏或麦克风断开时自动转写保存，并在说话停顿时按片段增量写入草稿。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节</summary>

服务将每个 MCP 服务器与 Mesh 会话令牌关联。回复会唤醒工作会话。静默退出或回合失败可触发升级处理。交接独立于派单，直接投递消息。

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

能力说明列出 `dshm` 操作。派单与回复以消息形式送达目标会话。

#### Token 影响

Token 数量取决于提交的内容和所选模型。

#### KV 缓存影响

外部智能体决定是否跨轮次复用前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 工作会话空闲不代表任务结束。只有明确上报结果才能将派单标记为成功。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作说明</summary>

无。

</details>
