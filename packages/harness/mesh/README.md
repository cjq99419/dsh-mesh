---
description: "Coordinate work across DSH and external sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-harness-mesh

English | [中文](README.zh.md)

## Summary

Coordinate work across DSH and external sessions. Dispatch tasks to workers or hand off a message to another session. The coordinator can answer questions and inspect explicit task outcomes.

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

This plugin is **exclusively for `dsh-mesh`** (requires matching `dsh-mesh` kernel and `@deepseek-ai/dsh-harness-runtime` version `0.4.0-rc.1`; unsupported on vanilla upstream DSH). The Web profile mounts `@deepseek-ai/dsh-harness-mesh`. Use `dshm guide` for the available commands. A worker asks with `ask`, the coordinator answers with `reply`, and the worker reports its outcome with `done`. Built-in Chrome DevTools MCP (`chrome-devtools-mcp@1.9.0`) is configurable under Settings -> DSH Mesh for both DSH Standard and external harnesses; by default it runs headless Chrome streamed live into the right-sidebar **Agent browser** tab. When the optional voice-input bundle is active, the client plugin also shadows `conversation.input.activity` at higher priority to keep recording across window blur, auto-transcribe remaining speech on page hide or track loss, and commit pause-delimited segments incrementally into the draft.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals</summary>

The service associates each MCP server with a Mesh session token. A reply wakes the worker. A silent exit or failed worker turn can trigger escalation. Handoff delivers a message independently of task dispatch.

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

The capability card describes `dshm` operations. Dispatches and replies reach the receiving session as messages.

#### Token effect

Token counts depend on the submitted content and the selected model.

#### KV Cache effect

The external agent controls prefix reuse across prompts.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- An idle worker has no implied outcome. Only an explicit task report can mark a dispatch successful.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
