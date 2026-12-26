---
description: "Connect Codex to Mesh through ACP."
kind: "package-reference"
---

# @deepseek-ai/dsh-harness-codex

English | [中文](README.zh.md)

## Summary

Connect Codex to Mesh through ACP. The driver launches `@agentclientprotocol/codex-acp`. Model and permission choices come from the running server.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Sign in with Codex or set an API key. A custom base URL requires the gateway authentication method. Refresh models before selecting a default in Settings.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals</summary>

The adapter checks `read-only`, `workspace-write` or `agent-full-access` against the current session options.

[Package entry](src/index.ts)

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Harness packages](../README.md)

[Mesh migration guide](../../../docs/upgrade-guide/v0.3.0-rc.1/mesh-acp/guide.md)

-----

<a id="model-experience"></a>
## Model Experience

### Session input

#### What the model sees

`session/prompt` submits text and accepted attachments to Codex. The adapter applies Mesh instructions when opening the session.

#### Token effect

Token counts depend on the submitted content and the selected model.

#### KV Cache effect

The external agent controls prefix reuse across prompts.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- An executable override must support ACP v1. A failed resume leaves the saved identifier intact.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
