# Security policy

RunHQ Community runs coding agents, terminals and git on your machine, so we treat
security reports as our top priority.

## Reporting a vulnerability

Please **do not open a public issue**. Report privately through either:

- **GitHub Private Vulnerability Reporting**: the "Report a vulnerability" button on
  this repository's *Security* tab (preferred — it gives us a private advisory to work in), or
- e-mail **security@runhq.io**.

Include what you found, how to reproduce it (version or commit, platform, install route,
configuration), and the impact you expect. Encrypt if you wish; ask for a key in your
first message.

## What happens next

| When | What |
|---|---|
| within **72 hours** | we acknowledge your report |
| within 7 days | we confirm or rule out the issue and share a severity assessment |
| fix | we develop the fix in a private advisory and credit you (unless you prefer not) |
| **90 days** after the report at the latest | coordinated public disclosure, with a GitHub Security Advisory and a CVE where one applies |

We may agree a different date with you — earlier once a fix ships, or later if a fix
needs it and the issue is not being exploited. If a vulnerability is actively
exploited, we may disclose sooner to protect users.

## Supported versions

| Version | Security fixes |
|---|---|
| latest release | yes |
| previous minor release | for 90 days after the next minor release |
| older | no — please upgrade |

Fixes are released as new versions; container images and release artefacts are signed
(see the release notes for verification steps).

## Safe harbour

We will not pursue or support legal action against you for security research that:

- is done in good faith to find and report vulnerabilities in RunHQ Community,
- only uses installations you own or have permission to test (never other people's
  data or RunHQ's hosted service without written permission),
- avoids privacy violations, data destruction and service disruption,
- gives us reasonable time to fix the issue before disclosure, as above.

If a third party brings action against you for research that follows this policy, we
will make it known that you acted with our authorisation.

## Scope

In scope: this repository's code, its container image and release artefacts.
Out of scope: social engineering, physical attacks, denial of service by volume, and
issues in third-party tools RunHQ starts but does not ship (for example the Claude
Code or Codex CLIs — report those to their vendors).
