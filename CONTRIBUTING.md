# Contributing to RunHQ Community

Thanks for helping! A few things make reviews fast.

## Before you start

- **Bugs**: open an issue with steps to reproduce, what you expected and what happened.
- **Features**: open an issue or discussion first, so we can agree on the approach
  before you write code.
- **Security issues**: never in public — see [SECURITY.md](SECURITY.md).

## Contributor License Agreement

Every contributor signs the [CLA](CLA.md) once. The CLA Assistant bot comments on your
first pull request with a link; the PR can be merged after you accept. (RunHQ also ships
the code in its hosted product; the CLA is what allows that.)

## Development

Requirements: Node.js 22+, pnpm 9 (`corepack enable`), git.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm dev                      # server on 127.0.0.1:3001
pnpm dev:web                  # web app (Vite dev server)
```

Checks CI runs on every pull request — run them before you push:

```sh
pnpm test                     # server, web and script tests
pnpm check-edition-isolation  # shared code must not depend on edition implementations
pnpm leak-scan                # no internal hosts, personal data or secrets
pnpm check-licenses           # dependency licences compatible with AGPL-3.0
```

## Pull requests

- One topic per PR, with tests for behaviour changes and a clear description of *why*.
- Keep commits signed off by you; we squash on merge.
- Never commit secrets, real customer data or personal e-mail addresses. Tests that need
  keys or tokens generate them at runtime; use `example.com` addresses in fixtures.
- Do not add inline scanner suppressions (`gitleaks`/`trufflehog` ignore comments) —
  CI rejects them. If a rule misfires, change the rule set in a separate PR.
- New dependencies must have a licence the AGPL-3.0 policy allows
  (`scripts/lib/licensePolicy.json`) and be justified in the PR.

## Code of conduct

Be kind and assume good faith. Harassment of any kind is not tolerated; maintainers may
remove content and block participants who don't follow this.
