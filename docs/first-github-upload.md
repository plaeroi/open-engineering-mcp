# First GitHub upload checklist

The first private upload is complete at [plaeroi/open-engineering-mcp](https://github.com/plaeroi/open-engineering-mcp). Hosted CI and live Codespaces verification have passed. The checklist below remains useful for future visibility or release reviews; see [verification status](verification-status.md) for current evidence.

This is preparation for source hosting, not a production-release declaration.
No repository, commit, remote, push, tag, or package publication is created by
this document. The Apache-2.0 license and package version remain unchanged.

## Before upload

- Review all tracked changes and all untracked source, tests, scripts, and docs.
  Include the internal runner replacement when recording its old-file deletion.
- Keep node_modules, local credentials, approval databases and their sidecars,
  personal CAD models, and logs out of Git. Ignore rules are preventive; they do
  not remove already tracked files or secrets from history.
- Review commit history as well as the current tree for private information.
  Automated pattern searches cannot certify that a repository contains no secrets.
- Run `npm ci`, `npm run check`, `npm run format:check`, and `git diff --check`
  in the intended supported environment. Native Windows checks require the
  configured PowerShell 7 test executable; Linux skips Windows-specific cases.
- Read README.md, SECURITY.md, and docs/local-operations.md. Confirm that their
  prototype status and trust assumptions match the intended public description.

## Publication decisions

The owner must choose GitHub account, repository name, and public/private
visibility, and authorize the first commit and push. Keep `private: true` in
package.json: publishing source does not authorize npm distribution. For an
existing local Git repository, create an empty GitHub repository to avoid an
unrelated initial README or license history, then connect and push only after
review. Actual commands should use the owner's verified repository URL.

A public repository makes its committed history available to others. Enable
private vulnerability reporting if available and verify that the security
reporting route works. Do not claim it is enabled before checking GitHub.

## After the authorized first push

Check the Node.js 22/24 Linux and Windows Actions matrix and investigate failures.
Local passing results are not hosted CI results. Keep the initial description
explicitly at prototype status; no production release tag is prepared here.

Remaining production acceptance includes live alternate-account and remote-host
Windows validation, deployment-specific archive budget review and maintenance policy,
and the documented same-path document-reopen identity limitation. The live
nose-to-fuselage switch rejection is complete and does not require repeating.
