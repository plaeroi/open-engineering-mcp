# ADR 0001: Use the Official MCP TypeScript SDK

- **Status:** Accepted for the initial prototype
- **Date:** 2026-12-10

## Context

The project needs to expose tools, resources, and prompts to compatible AI hosts. MCP already defines the protocol and provides official SDKs.

## Decision

Use the official MCP TypeScript SDK v2 for the first server. Pin the SDK version in `package.json` and upgrade deliberately after reviewing release notes and compatibility tests.

## Consequences

- We inherit protocol handling and schema behavior from the official SDK.
- Our value is the reusable engineering connector framework, conventions, testing, and developer experience—not a competing protocol implementation.
- The Python SDK can be added as a first-class connector option in a later milestone after TypeScript contracts are established.
- Protocol and SDK upgrades require tests against the supported host/client matrix.
