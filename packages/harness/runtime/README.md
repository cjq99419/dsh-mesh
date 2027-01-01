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

Permission preset changes reach a live driver session: ACP adapters switch their `mode` in place, while Antigravity's sandbox is a process launch flag. An Antigravity restart interrupts the active turn and queues a `harness-permission-change` context message so the resumed session continues the same task.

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

Every external session also receives the Standard progress-update and local file-link guidance, so the driver sends brief updates at natural checkpoints and formats local file references without `file://` URLs. Assistant text streamed by external drivers or imported from native history also rewrites local `file://` Markdown links and images outside code into angle-bracketed paths for DSH previewing. The runtime records the merged instructions as `developer/message` and passes them to the driver alongside the session-specific MCP configuration. A permission-triggered Antigravity restart also delivers a `harness-permission-change` context message that asks the model to continue its interrupted task.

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
