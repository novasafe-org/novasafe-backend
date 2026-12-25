# Git workflow

Practical notes for shipping changes in `novasafe-backend`. Default branch is `master`.

## Branches

Create a branch from latest `origin/master`. Use:

- `feat/<area>-<short-name>` for features (`feat/cards-v1`)
- `fix/<area>-<short-name>` for fixes (`fix/documents-list-offset`)

Keep the name lowercase and hyphenated. Do not commit directly to `master`. Do not force-push `master`.

## Pull requests

1. Commit on the feature/fix branch. Pre-commit runs Gitleaks on staged files (`pnpm run gitleaks:staged`). Do not skip hooks.
2. Push the branch: `git push -u origin HEAD`.
3. Open a PR against `master`:

```bash
gh pr create --base master --title "fix(area): short why" --body "..."
```

4. Wait until required CI is green (`gh pr checks`).
5. Squash-merge once checks pass:

```bash
gh pr merge <number> --squash
```

Squash titles on `master` look like `fix(documents): accept list limit and offset for paging (#253)`. After merge, a `chore(release): vX.Y.Z [skip release]` commit may land on `master` automatically.

Do not merge if any required check failed. Fix, push, and wait for CI again.

## Dependency overrides and the lockfile

Transitive HIGH/CRITICAL findings from Trivy are pinned in `pnpm-workspace.yaml` under `overrides`, then the lockfile is refreshed with `pnpm install`. Commit both files together.

Example from the htmlparser2 / html-to-text chain (`CVE-2026-145164`, `CVE-2026-145165`): `htmlparser2` 8 pulled `domutils@3.2.2`. The workspace now overrides:

```yaml
html-to-text: 10.0.1
htmlparser2: 10.1.0
domutils: 4.1.0
```

After editing overrides:

```bash
pnpm install
# confirm the resolved version
pnpm why domutils
```

CI installs with `pnpm install --frozen-lockfile`, so a lockfile that does not match `pnpm-workspace.yaml` will fail the pipeline. Prefer an override over a one-off `package.json` bump when the vulnerable package is transitive.

If Trivy still reports a fixed CVE, check `.trivyignore` only for findings that are accepted and documented. Do not ignore a HIGH/CRITICAL just to get CI green.

## CI expectations

PRs that touch `services/core/**`, `services/admin-app/**`, `common/feature-flags/**`, the listed scripts, or CI workflows run `.github/workflows/ci.yml`:

| Check | What it does |
| --- | --- |
| Gitleaks | Secret scan |
| Feature flags (unit) | Builds `@novasafe/feature-flags`, then core and admin unit tests |
| Build (core image) / Build (admin image) | Docker images for scan |
| Trivy (core image) / Trivy (admin image) | Fails on CRITICAL or HIGH (`ignore-unfixed: true`) |
| API security smoke | Currently skipped (`if: false`) |

A docs-only change at the repo root may not start this workflow because of the path filters. Treat a missing run as “no CI triggered,” not as a pass, if the change also touches scanned paths.

On push to `master`, the same security jobs run, then images can deploy. Release bumps are path-based: core changes release the mobile API; admin-app changes release the admin API.

Weekly Trivy re-scans can fail `master` after a new CVE lands even if the last merge was green. Fix those with a new override PR, the same way as the htmlparser2 pin.
