---
description: "Run a Mesh external session over ACP v1 stdio."
kind: "package-library"
---

# @deepseek-ai/dsh-harness-acp-client

English | [中文](README.zh.md)

## Summary

Run a Mesh external session over ACP v1 stdio. Claude Code, Codex and Antigravity share `AcpDriver`. Each live session owns a child process. Probes and history requests run separately.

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

Call `diagnose()` for version, authentication and unavailable features. `models()` reads `session/options` when offered and otherwise opens a short session. The client selects the advertised model, then checks the updated thought levels. An unsupported mode, attachment or instruction rejects the request before prompting.

Archiving or restoring a Mesh-created session updates its native thread when the adapter supports it. The client prefers standard ACP archive methods. For Codex and Claude Code it also negotiates the AIR `sessionIndex` extension and uses `_session/archive` or `_session/unarchive` when the adapter advertises `sessionArchive`. Imported copies leave the original conversation unchanged.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals</summary>

[Connection](src/connection.ts) negotiates capabilities with `@agentclientprotocol/sdk/unstable` and closes the process after cancellation times out. [Session](src/session.ts) supplies the working directory, MCP servers and appended instructions to new and resumed sessions. [Turn](src/turn.ts) filters updates by identity and answers permission requests and form elicitations. History uses `_session/read` when advertised, otherwise `session/load`.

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

`session/prompt` carries user text and supported attachments. Mesh supplies the additional instructions and the session-specific `dshm` tools at session setup.

#### Token effect

Token counts depend on the submitted content and the selected model.

#### KV Cache effect

The external agent controls prefix reuse across prompts.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The client supports text and choice forms. URL requests and unsupported fields cannot be accepted. External archive requires the ACP archive capability.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
