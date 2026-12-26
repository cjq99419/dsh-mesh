---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-26-mesh-acp-instructions

English | [中文](2026-12-26-mesh-acp-instructions.zh.md)

## Summary

Mesh records instructions passed to ACP agents in developer messages with the harness-instructions source.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-mesh-acp-instructions
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "4509e99abf47121f2f954381c06872cbf90accdb1c222897e73bd8cc81080762"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "3ec9ea56531d0724e4a7137d80e0a4e560ff71511c0b2d10c975d2430bd6947a"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "66c12bde202b9476d3a8a0d57464ffa7854b8c9b76d145608312add71f011088"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "e486ca18cbbe757d04ccc38279b7506558512d38f68f9e81a162a769dbc874a8"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

New readers accept every existing V4 message source. Earlier V4 readers retain the developer role, text and catalog form and fall through unfamiliar source kinds in the extensible MessageSourceMap. No existing source changes meaning. Inbox, user message and title request schemas also reference the shared source type.

<a id="verification"></a>
## Verification

The Web snapshot in apps/web/tests/harness-acp.snapshot.ts passed with a V4 developer message carrying the instructions. The harness suite passed all 84 tests, including history and resume cases.

<a id="dev-note"></a>
## Dev Note

None.
