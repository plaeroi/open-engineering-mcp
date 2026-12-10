# Contributing

Thanks for considering a contribution to Open Engineering MCP.

## Before you start

- Read the project README and the relevant architecture decision records.
- Search existing issues and pull requests before starting substantial work.
- For large features or breaking changes, open an issue first to discuss scope and design.
- Keep pull requests focused and explain the problem they solve.

## Development setup

1. Install Node.js 22 and npm.
2. Clone the repository.
3. Run `npm ci`.
4. Run `npm run check`.
5. Run `npm run format:check`.

## Pull request expectations

- Include or update tests for behavioral changes.
- Update documentation when public behavior or configuration changes.
- Do not introduce secrets, credentials, private datasets, or unlicensed material.
- Keep application-specific computation inside the application connector that owns it.
- Separate read-only operations from operations that modify state or trigger expensive work.
- Validate all external inputs and avoid arbitrary shell execution.
- Do not claim scientific correctness without an appropriate reference test or validation record.

## Commit messages

Use clear, imperative messages, for example:

- `Add connector manifest validation`
- `Document artifact reference format`
- `Test permission policy defaults`

## Code of conduct

Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
