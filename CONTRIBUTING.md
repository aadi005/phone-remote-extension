# Contributing

Thanks for helping. These rules apply to people and AI agents alike.

## Branches

| Branch | Purpose | Changes by | Merged into |
| --- | --- | --- | --- |
| `main` | Released, tested code | PR from `development` only, owner approves | — |
| `development` | Integration branch (default) | PRs from feature branches only | `main`, one PR per release (merge commit) |
| `<type>/<topic>` | One piece of work: `feat/`, `fix/`, `docs/`, `chore/`, `test/` | its author | `development` (squash), then deleted |

- Branch from the latest `development` and open your PR against `development`.
- Rebase onto `origin/development` before opening or updating a PR, and re-run the checks if the tree changed.
- `main` and `development` are protected on GitHub: no direct pushes, no force pushes, no deletion, a
  reviewed PR is required. Also install the local hook once per clone: `scripts/hooks/install.sh`.
- Outside contributors: fork, branch, and open the PR from your fork to `development`.

## Before you start

Check the open issues and PRs. If someone already has the work in an open PR, pick something else or
comment to agree an order. For a large change, open an issue first.

## Every PR

1. **One topic, small.** Soft limit 300 changed lines (added + deleted, excluding lockfiles, vendored and
   generated files), hard cap 500. Split larger work into stacked PRs. Never drop tests to fit.
2. **Tests** for new non-trivial logic, and doc updates in the same PR.
3. **Review** by someone who did not write it. The review checks correctness, tests, docs, and a mandatory
   **Cut input handling** section: no validation, guard or error path was removed or weakened to shorten the
   code. A guard that looks dead is flagged, never deleted.
4. **Run every check locally** on the exact head commit and paste the result into the PR. Also load the
   unpacked extension in Chrome and try the changed feature for real (smoke test), and say what you ran.
5. **Merge:** feature PRs are squash-merged into `development` and the branch is deleted.
   `development` → `main` uses a merge commit, approved by the owner.

## No GitHub Actions

This repository does not use GitHub Actions or any hosted CI, and PRs that add workflows will not be merged.
Every check runs locally before pushing.

## Secrets and third-party code

- Never commit credentials, API keys, tokens, `.env` files or private keys (`*.pem`). A committed secret is
  leaked: revoke and rotate it, then remove it from history.
- Vendored third-party code must keep its license file, with its source and version noted. Only copy code
  whose license allows it to be included in this project.

## License

This project is not open source (see the License section of the README). By contributing you agree that the
owner may use, modify and distribute your contributions as part of the project.
