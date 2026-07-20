# Changelog

## 2.0.0

- Replaced the flat 48-tool catalog with 14 intent-oriented default tools and policy-gated mutation/deployment tools.
- Added version-aware command discovery from `nix __dump-cli` with a Nix 2.18–2.34 fallback catalog.
- Added contract-backed inputs, outputs, annotations, manuals, resources, prompts, and structured execution envelopes.
- Added bounded durable run logs, Nix JSON diagnostics, progress, cancellation, timeouts, and optional MCP tasks.
- Added safe, developer, and operator policies plus two-phase deployment for deploy-rs, nixos-rebuild, and nixos-anywhere.
- Added discovery evaluation, deployment tests, Nix packaging, and CI.

See [MIGRATION.md](MIGRATION.md) for breaking changes.
