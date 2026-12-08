# CI foundation verification log

**Recorded:** 2026-12-08 21:43 UTC
**Branch:** `chore/ci-foundation-23-25`
**Base commit reviewed:** `65a7defa69df44e54363d55f1478aa7bdd07169f`
**Related work:** GitHub issues #23, #24, #25 and draft pull request #41

## Status summary

| Activity | Status | Evidence |
| --- | --- | --- |
| Repository clone, branch switch and initial clean-tree check | Completed | Branch switched to `chore/ci-foundation-23-25`; the initial status was clean. |
| Repository and CI review | Completed | Reviewed the requested instructions, setup/reference documents, manifests, Docker files, workflow, template, lint/format files and skeleton test. |
| GitHub issue and draft PR review | Completed | Read issue descriptions/comments for #23–#25 and draft PR #41 through the GitHub read-only API. |
| Cross-spawn remediation | Completed | `npm audit fix` without `--force` updated the lockfile; runtime audit is now clean. |
| Root lint | Passed | `npm run lint` completed successfully. |
| Root tests | Passed | `npm test`: 3 passed, 0 failed. These are currently skeleton portal smoke tests. |
| Formatting command | Passed | `npm run format` completed successfully. Mechanical changes outside this task were reviewed and reverted. |
| Runtime dependency audit | Passed after remediation | `npm audit --omit=dev` reports `found 0 vulnerabilities`. |
| Gateway install/audit | Passed | `gateway/npm ci` and `gateway/npm audit --omit=dev` passed; the package has no dependencies. |
| Gateway lint/test | Unavailable | `npm run lint` and `npm test` report missing scripts in `gateway/package.json`. |
| Docker Compose deployment | Skipped | Docker is not installed on this host, so no containers, fictional `.env`, or local services were started. |
| Commit/push/PR update | Planned, approval required | No commit, push, merge, or remote PR update was performed. |

## Initial CI result

The first CI run on commit `65a7def` was checked through GitHub. Secret scan, lint and PostgreSQL tests succeeded. The dependency-audit check failed. This matches the supplied coursework evidence and was not re-labelled as a local result.

## Dependency vulnerability

The host initially had no `node` or `npm` command. A temporary portable Node.js runtime was used only for verification: Node `v24.23.0` and npm `11.21.3`.

Commands and observations:

```text
npm ci
  Passed after the temporary Node directory was added to PATH.

npm explain cross-spawn
  cross-spawn@7.0.6
  node_modules/cross-spawn
    cross-spawn@^7.0.6 from cross-env@10.1.0
      cross-env@^10.1.0 from argon2@0.45.2
    cross-spawn@^7.0.6 from eslint@10.15.0

npm audit --omit=dev  [before fix]
  1 critical vulnerability in cross-spawn 7.0.0–7.1.0.
  Advisories: GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh,
  GHSA-w3gc-668g-rf8f.

npm audit fix
  Passed without --force. No package.json dependency was added or changed.

npm audit --omit=dev  [after fix]
  found 0 vulnerabilities.
```

The affected lockfile version was `cross-spawn` `7.0.6`. The available compatible fix selected by npm was `7.1.2`; the patched 7.x line is compatible with the existing `^7.0.6` ranges. The lockfile also refreshed the dev-only `minimatch` entry from `11.0.9` to `11.0.12` and added the root package license metadata. No application source was changed.

`npm ci` still reports two moderate vulnerabilities when all development dependencies are included. They are in the development migration/tooling graph (`glob`/`minimatch`); the required runtime-only audit with `--omit=dev` is clean. They should be reassessed when the development toolchain is next upgraded, without weakening CI.

## CI foundation review

The existing implementation for issues #23–#25 provides:

- Pull-request and `main` push triggers.
- Read-only workflow contents permission.
- SHA-pinned checkout and Node setup actions.
- `npm ci` for lint and PostgreSQL test jobs.
- A PostgreSQL 17 service using the isolated `garage_test` database and health check.
- Synthetic CI environment values and an ephemeral session secret.
- Runtime dependency audit and Gitleaks history scan.
- Job timeouts, concurrency cancellation and normal failure propagation.

The workflow does not run a separate gateway job. The gateway currently has no lint/test scripts and no dependencies, so the recommendation is to add a small gateway job only when those scripts or dependencies are introduced. Issue #24's formatting command is available locally, but the current workflow does not enforce a formatting check.

## Local deployment

**Skipped:** `docker` and `docker compose` were not available. Consequently, the instructions in `docs/SETUP.md` were not executed, and the following evidence was not claimed:

- Container health.
- Customer portal access at `http://app.localhost:3000`.
- Staff portal access at `http://staff.localhost:3000`.
- Mailpit access at `http://localhost:8025`.

No public deployment was attempted. No `.env` file or real credential was read or created.

## Files modified by this verification

- `package-lock.json`: dependency remediation from `cross-spawn` 7.0.6 to 7.1.2 and npm lock metadata refresh.
- `docs/development/ci-foundation-verification.md`: this evidence log.

The formatter briefly produced mechanical changes in unrelated documentation and application files. Those changes were reviewed and removed; they are not part of this verification change.

## Remaining risks and limitations

- The application test suite is still the three skeleton smoke tests; full story/security acceptance coverage remains future work.
- Docker-based PostgreSQL and end-to-end portal verification remain unexecuted on this host.
- The production Dockerfile line `RUN npm cli --omit=dev` was reviewed but not changed or executed; it should be confirmed by the team before using the production image.
- The gateway has no lint/test scripts and is not independently exercised by CI.
- Issue #23's repository settings are still outstanding: branch protection for `main`, required pull request approval and required CI checks, CODEOWNERS, pair labels, and `.gitattributes` for LF line endings were not created by this branch.
- Draft PR #41 remains the existing PR to update after approval; no duplicate PR was created.

## AI assistance declaration

AI assistance was used to inspect the repository, review the CI foundation, run the dependency and verification commands, update the generated lockfile through `npm audit fix`, and write this evidence log. A team member must review the diff, understand every line, and approve the eventual commit and PR update. No secrets, credentials, or real personal data were used.
