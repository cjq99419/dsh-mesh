---
description: "Use one API for external sessions."
kind: "package-library"
---

# @deepseek-ai/dsh-harness-interface

English | [中文](README.zh.md)

## Summary

Use one API for external sessions. Implement `HarnessDriver` to supply catalogs and open or resume a session. Consume the async event stream until a terminal event arrives.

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

Use `HarnessSession.send` for each turn. Pass the exact request and option identifiers to `approve`. A withdrawn request expires even if the user has the dialog open.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals</summary>

`HarnessSessionState.driverSessionId` belongs to the driver. The runtime persists its association with a DSH session. Optional history operations accept this same identifier.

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

`HarnessTurnInput` carries text and attachments. Each driver controls the model request.

#### Token effect

Token counts depend on the submitted content and the selected model.

#### KV Cache effect

The external agent controls prefix reuse across prompts.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A driver may omit history operations. Consumers must check support before importing a conversation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
