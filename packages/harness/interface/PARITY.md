# External driver verification

Run `pnpm exec vitest run packages/harness/acp-client` to check the [ACP client](../acp-client/README.md) against the [stdio fixture](../acp-client/tests/peer.mjs). The fixture exercises configuration, interaction, prompt streaming, cancellation, history and identity checks without reading an account.

A live check requires a configured environment. Use **Settings → Agent harnesses** to check each adapter and refresh its options. Select a model and an available reasoning level in a new conversation. A successful handshake confirms the protocol version. Only a completed model request confirms inference access.

See [Web and Mesh checks](NATIVE_PARITY.md) for transcript and orchestration coverage.
