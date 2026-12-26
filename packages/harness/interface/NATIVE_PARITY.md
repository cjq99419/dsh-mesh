# Mesh integration checks

After building, run `pnpm run test:snapshot apps/web/tests/harness-acp.snapshot.ts`. The Web profile starts an ACP fixture, sends the Mesh session identity and instructions, and reads back the logged V4 conversation. The [recording](../../../snapshots/web/harness-acp/session.v4.jsonl) contains the expected text, reasoning, tool and usage events.

Run `pnpm exec vitest run packages/harness/mesh packages/harness/runtime` to check dispatch, wakeup, handoff, escalation and independent session bindings. The coordinator requires an explicit worker report before marking a task complete.

For the connected adapter checks, see [external driver verification](PARITY.md).
