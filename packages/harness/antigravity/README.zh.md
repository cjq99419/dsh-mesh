---
description: "通过 ACP 将 Antigravity 接入 Mesh。"
kind: "package-reference"
---

# @deepseek-ai/dsh-harness-antigravity

[English](README.md) | 中文

## 概述

通过 ACP 将 Antigravity 接入 Mesh。驱动启动 `agy acp`。模型与权限选项来自运行中的服务器。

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

安装 `agy` 并登录或配置 Gemini API 密钥。设置中的路径指向 `agy` 本身。在设置中刷新模型后再选择默认值。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节</summary>

只有选择完全访问时才停用 `--sandbox`。切换完全访问会重启连接。服务端声明的 Antigravity 扩展负责追加 Mesh 指令。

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

`session/prompt` 将文本和已接受的附件发送给 Antigravity。适配器在打开会话时应用 Mesh 指令。

#### Token 影响

Token 数量取决于提交的内容和所选模型。

#### KV 缓存影响

外部智能体决定是否跨轮次复用前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 自定义可执行文件必须支持 ACP v1。恢复失败会保留原始标识。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作说明</summary>

无。

</details>
