# Security Policy

## Supported versions

During the prototype stage, security fixes are applied to the latest version on the default branch. Once tagged releases exist, this policy will list supported release lines.

## Reporting a vulnerability

Please do not report exploitable vulnerabilities in public issues.

Use GitHub's **Report a vulnerability** feature in the repository's Security tab when it is available. If that feature is unavailable, contact the repository maintainers privately through a verified channel listed on the repository profile.

Include the affected version or commit, impact, reproduction steps, and any suggested mitigation. Do not include real credentials or private user data in the report.

## Security expectations

- Never commit secrets or credentials.
- Treat connector inputs and application outputs as untrusted data.
- Apply least-privilege permissions.
- Require explicit approval for consequential writes, exports, or expensive jobs.
- Do not expose arbitrary shell or code execution through generic tools.
- Redact tokens and sensitive values from logs.
