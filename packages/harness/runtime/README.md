---
description: "Manage external conversations in the Web and Desktop apps."
kind: "package-reference"
---

# @deepseek-ai/dsh-harness-runtime

English | [中文](README.zh.md)

## Summary

Manage external conversations in the Web and Desktop apps. Select a harness before the first message. Use the composer for the next model and reasoning level. The runtime remembers which adapter owns each conversation.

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

The Web profile mounts `@deepseek-ai/dsh-harness-runtime`. Configure executable paths and credentials in **Settings → Agent harnesses**. The client subscribes to environment checks and model refreshes. Select an available source and destination workspace to import a separate copy.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals</summary>

[DriverAgent](src/driver-agent.ts) writes stream events to the Session log and routes approvals to the host. [NativeSync](src/native-sync.ts) lists sessions through the driver and imports complete text exchanges from an independent fork. The binding store rejects duplicate owners. An unconverted legacy import stays read-only.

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

The runtime records the Mesh instructions as `developer/message` and passes them to the driver alongside the session-specific MCP configuration.

#### Token effect

Token counts depend on the submitted content and the selected model.

#### KV Cache effect

The external agent controls prefix reuse across prompts.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Imported copies omit unfinished exchanges and private reasoning. Archive synchronization requires adapter support and skips the original conversation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
