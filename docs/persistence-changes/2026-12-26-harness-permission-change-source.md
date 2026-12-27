---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-26-harness-permission-change-source

English | [中文](2026-12-26-harness-permission-change-source.zh.md)

## Summary

Adds the `harness-permission-change` message source kind, which the external harness runtime writes on the continuation message it sends after restarting Antigravity to apply a permission preset change.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-harness-permission-change-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-26-mesh-acp-instructions"
    after: "50d87730898277e890440e7f7e6b397ec453eee44c7b3bc14f4a322e035b4a8f"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-26-mesh-acp-instructions"
    after: "bc54a7ae7de723af72fb7a014e4f7ff77cb8b3e4389871a74ddb91f3d5dc7ea5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-26-mesh-acp-instructions"
    after: "04aff5e7dfdb70e0f636893004ef6412b39162640f962b402e7cacfe0897c64b"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-26-mesh-acp-instructions"
    after: "3e711ae70db994b5530983ff57ee15ecd13807775db56fb7daed2dcef3d14e62"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing records remain valid; no existing variant changes. MessageSource is merge-extensible and every reader falls through an unknown kind: model request reconstruction keeps the message as user input, and older readers preserve the content without interpreting the attribution. The kind is attribution-only and imposes no validation, replay, or authority requirement, so a newer reader reads every older log unchanged.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/harness/acp-client/tests/client.spec.ts packages/harness/runtime/tests/driver-runtime.spec.ts packages/harness/runtime/tests/layer1-acp-factory-integration.spec.ts: 54 tests passed, including the mid-turn permission change test that exercises the continuation message.

<a id="dev-note"></a>
## Dev Note

None.
