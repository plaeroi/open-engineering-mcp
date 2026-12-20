# open-engineering-mcp v0.1.0

Experimental preview for local use. Connect local engineering tools to MCP clients with explicit approval for supported operations.

## Try the release

Use Node.js 24 and npm. Start at the root of a fresh source checkout. The commands below target the core example. See the README for additional interfaces and platform requirements.

```shell
npm ci
npm run check
```

## Verification

94 passed and 7 skipped in the default Windows run. Five opt-in native checks passed separately. These results come from local Windows verification. They exclude hosted CI for this release. No physical validation or security certification is claimed.

## Operating limits and security

The default server exposes project information and planning. The conversion demo requires approval. SOLIDWORKS inspection is optional and read-only. Follow the private reporting guidance in SECURITY.md. Remove credentials, local paths and proprietary inputs from reproductions.

## Further work

Test identity boundaries across Windows accounts.
