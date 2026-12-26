---
kind: upgrade-guide
description: "Mesh external harnesses require ACP adapters and negotiated session controls."
---

# External Mesh sessions use ACP

English | [中文](guide.zh.md)

## Change

Claude Code and Codex executable overrides now select ACP servers. A path to the ordinary CLI cannot serve those requests. Antigravity requires an `agy` installation with the `acp` subcommand. Model identifiers, reasoning levels, permission modes and history operations depend on the connected server. Archiving stays local when the adapter has no archive operation.

## Migration

1. In **Settings → Agent harnesses**, clear Claude Code and Codex `executablePath` overrides to use the packaged adapters, or point them to `claude-agent-acp` and `codex-acp`. Keep the path to `agy` for Antigravity.
2. Recheck the environments and refresh models. Sign in if requested. Replace unsupported defaults with identifiers from each refreshed list.
3. Open a saved conversation in its original workspace and verify that the adapter accepts its stored identifier. If resume or fork is unavailable, retain the original and start a new Session explicitly. Mesh never sends a new turn to the source of an unconverted import.
4. Driver consumers should replace `parseAgyModelsOutput` with `await driver.models()`. The constructor option `executable` follows the same rules as the Settings path.
