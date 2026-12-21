# Contributing to Zaplie

Read the [operating rules in AGENTS.md](./AGENTS.md#operating-rules) first. The
two that matter most: this repository is **public**, and anything named
`REACT_APP_*` ships to every visitor's browser, so a secret never goes there.

## Set up

Zaplie runs on Node 24 only, with npm:

```bash
nvm install 24 && nvm use 24
npm ci --allow-git=root
cd tabs && npm ci
```

npm 12 refuses the pinned `agent-pulse` git dependency without that flag.

[AGENTS.md](./AGENTS.md#build-run-test) lists the commands for each package.
[docs/TESTING.adoc](./docs/TESTING.adoc) explains how to test.

## Before you push

Run these in each package you changed (the repository root, `tabs/`):

```bash
npm run lint
npm run format:check
npm run typecheck
```

Then the tests: `npm test` at the root; in `tabs/`,
`CI=true npm test -- --watchAll=false` and `npm run test:backend`.

## Pull requests

Start from the template. The _PR Lint_ check
([pr-lint.yml](./.github/workflows/pr-lint.yml)) fails a pull request that
breaks one of these rules:

- **Title:** `<type>: <subject>`, with one of `feat`, `fix`, `perf`,
  `refactor`, `chore`, `ci`, `docs`, `deps`, `test`, `build` or `style`. No
  scope (`feat(auth):`) and no `!`.
- **Issue:** `feat`, `fix`, `perf` and `refactor` need a line that starts with
  `Fixes #nnn`. It closes the issue on merge, so use it only when the pull
  request covers the whole issue; otherwise split the issue first.
- **Body:** at least 40 characters, saying what changed and why.
- **Test plan:** a `## Test plan` section with steps a reviewer can follow, or
  `N/A: <reason>`.

Add a `## Screenshots` section for anything people see, with made-up data.

Open the branch in this repository if you have write access, otherwise from a
fork, against `main`.

## Checks and reviews

| Check                  | What it does                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| Lint & Format          | ESLint, Prettier and the type check, for the bot and `tabs/`                                      |
| Unit Tests             | Jest for the bot, with the coverage ratchet; Jest and the backend's `node:test` suite for `tabs/` |
| Build Verification     | builds the bot, `tabs/` and `functions/`, and scans the browser code for credential names         |
| PR Lint                | the rules above                                                                                   |
| Secret Scan (gitleaks) | scans the pull request's commits for secrets                                                      |
| CodeQL                 | static security analysis                                                                          |

**Coverage ratchet:** `npm run coverage:ratchet` fails when the bot's coverage
drops below `.coverage-baseline.json`. Add tests; do not lower the baseline.

**Reviews:** Copilot reviews when a reviewer requests it (not on every pull
request). For a CodeRabbit review, post `@coderabbitai review` as a comment.
The code owner reviews before merge. Answer every review comment, with a fix or a reason.
