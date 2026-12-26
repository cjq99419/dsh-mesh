---
description: "Run external agents alongside the built-in DSH loop."
kind: "package-group"
---

# harness/ — Mesh sessions

English | [中文](README.zh.md)

## Summary

Run external agents alongside the built-in DSH loop. The runtime connects the chat UI to each driver. Mesh coordinates work across sessions.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | Role |
|---|---|
| [`interface`](interface/README.md) | Use one API for external sessions. |
| [`acp-client`](acp-client/README.md) | Run a Mesh external session over ACP v1 stdio. |
| [`claude-code`](claude-code/README.md) | Connect Claude Code to Mesh through ACP. |
| [`codex`](codex/README.md) | Connect Codex to Mesh through ACP. |
| [`antigravity`](antigravity/README.md) | Connect Antigravity to Mesh through ACP. |
| [`runtime`](runtime/README.md) | Manage external conversations in the Web and Desktop apps. |
| [`mesh`](mesh/README.md) | Coordinate work across DSH and external sessions. |

<a id="related-documentation"></a>
## Related documentation

[Mesh sessions](../../docs/subsystems/harness.md)

[Agent lifecycle](../../docs/subsystems/core.md)

[Migration guide](../../docs/upgrade-guide/v0.3.0-rc.1/mesh-acp/guide.md)

<a id="dev-note"></a>
## Dev Note

Run `pnpm exec vitest run packages/harness` to exercise the drivers and task lifecycle.
