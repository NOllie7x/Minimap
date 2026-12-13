# Changelog

All notable changes to Minimap are documented here.

## [0.2.0] - 2026-12-14

### Added

- Read and write MCP tools with optimistic task version checks and idempotency.
- Persistent task leases, heartbeats, workspace binding, recovery and Worker CLI.
- Supervised automatic Worker execution with timeout and failure writeback.
- Trusted-gateway HMAC identity with timestamp and nonce replay protection.
- OIDC Bearer JWT/JWKS validation and browser Authorization Code + PKCE login.
- Signed browser sessions, logout, rate limiting, Origin checks and security headers.
- Personal Windows startup, scheduled backup and non-destructive restore drill.
- Safe project and task archive/restore with maintenance UI and archived-data filtering.
- Cross-platform GitHub Actions CI and unified `npm test` command.

### Changed

- Project branding, runtime files, environment variables and documentation are fully Minimap-based.
- SQLite schema migration 4 adds lease and workspace metadata.

## [0.1.0] - 2026-12-13

### Added

- Initial local SQLite task board, HTTP API, CLI and Web interface.
- Projects, tasks, transitions, activities, requests, reports and context packs.
