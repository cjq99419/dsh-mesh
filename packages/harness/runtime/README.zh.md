---
description: "在网页版和桌面端管理外部对话。"
kind: "package-reference"
---

# @deepseek-ai/dsh-harness-runtime

[English](README.md) | 中文

## 概述

在网页版和桌面端管理外部对话。发送首条消息前选择引擎。在输入区选择下轮模型和思考级别。运行时记录每段对话所属的适配器。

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

Web 配置加载 `@deepseek-ai/dsh-harness-runtime`。在**设置 → 智能体引擎**中配置路径和凭据。客户端订阅环境检查与模型刷新结果。选择可用的对话源和目标工作区即可导入独立副本。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节</summary>

[DriverAgent](src/driver-agent.ts) 将流式事件写入会话日志，并把审批交给宿主。[NativeSync](src/native-sync.ts) 通过驱动列举会话，从独立分叉导入完整文本问答。绑定存储拒绝重复占用。未能转换的旧导入保持只读。

权限预设变更会作用于存活的驱动会话：ACP 适配器就地切换 `mode`，而 Antigravity 的沙箱是进程启动参数。Antigravity 重启时会中断当前轮次，并排入一条 `harness-permission-change` 上下文消息，让恢复后的会话继续原任务。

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

每个外部会话还会收到 Standard 的进度更新与本地文件链接指引，让驱动在自然检查点发送简短进度并使用不带 `file://` 的路径格式。外部驱动流式输出或从原生历史导入的助手文本也会将代码块之外的本地 `file://` Markdown 链接与图片规范化为尖括号路径，供 DSH 侧边预览。运行时将合并后的指令记录为 `developer/message`，并把它们连同会话专属 MCP 配置交给驱动。权限触发的 Antigravity 重启还会投递一条 `harness-permission-change` 上下文消息，要求模型继续被中断的任务。

#### Token 影响

Token 数量取决于提交的内容和所选模型。

#### KV 缓存影响

外部智能体决定是否跨轮次复用前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 导入副本省略未完成的问答和内部思考。归档同步需要适配器支持，并跳过导入源。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作说明</summary>

无。

</details>
