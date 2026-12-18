# T26.1 PostgreSQL session store

## Implementation

`src/shared/session-store.js` implements the `express-session` Store interface over
the ERD `SESSION` table. The application injects one store into `express-session`
from `src/app.js`; the existing shared PostgreSQL pool remains the default.

Exported interfaces:

- `PostgresSessionStore`: `get`, `set`, `destroy`, `touch`, and session regeneration
  support through the `express-session` base store.
- `hashSessionId(sessionId, secret)`: HMAC-SHA-256 token hashing used for
  `SESSION.token_hash`.
- `revokeSession(...)`: revokes one session without deleting its row.
- `revokeAllSessionsForUser(...)`: reusable account-wide revocation for password,
  account, and authentication flows.
- `SESSION_IDLE_TIMEOUTS_MS` and `SESSION_ABSOLUTE_TIMEOUTS_MS`: the approved
  APP/STAFF timeout policy constants.

## Security decisions

- Raw session IDs are never persisted; only an HMAC-SHA-256 digest is used as the
  database key.
- Persisted session state is limited to the cookie, CSRF token, portal marker,
  validated user identity, flash messages, and the documented sign-in-step state.
  Passwords, emailed codes, raw tokens, and arbitrary state are rejected.
- APP and STAFF portal markers are checked on load and copied cookies are revoked.
  Cookies are host-only, HttpOnly, Secure outside explicitly permitted local HTTP
  development, `SameSite=Lax` for APP, and `SameSite=Strict` for STAFF.
- `expires_at` is the smaller of the idle and absolute deadlines. The absolute
  creation timestamp is kept in existing JSONB state because `SESSION` has no
  creation-time column. Updates preserve it through a non-enumerable in-memory
  marker and overwrite the JSONB metadata from that marker.
- SQL updates require an unrevoked, unexpired row and an active account. A
  revoked or expired conflict returns an error instead of recreating the session.

## Testing and limitations

`tests/session-store.test.js` covers hashing, approved state, callbacks, account
status, portal cookies, timeout policy, rotation/revocation races, database
errors, and `ACCESS_DENIED` logging for copied cross-portal cookies.
`tests/session-store.integration.test.js` uses the real PostgreSQL schema when
available. It skips only for local non-CI runs without PostgreSQL; GitHub Actions
fails the test file if the PostgreSQL/schema probe fails.

Correction evidence from the CI failure investigation:

- GitHub Actions run `49658039054` established that lint, production dependency
  audit, and secret scanning passed while the database-backed auth tests failed
  because their test setup overwrote `DATABASE_URL`.
- The auth tests now preserve configured URLs, explicitly set development mode
  before importing configuration, derive exact configured `Host` values, create
  missing fictional fixture users, clean their session data, and close the pool.
- The session-store cookie test now checks both permitted local HTTP development
  behavior and secure-cookie behavior outside development. Local verification
  passes 8 focused tests; the PostgreSQL integration test is skipped locally only
  because PostgreSQL is not running.

The implementation was produced with AI assistance and reviewed against
`AGENTS.md`, `CONTRIBUTING.md`, the identity module instructions, ERD Section 1,
US-AUTH-05/06, NFR-SEC-04, AD-04, and AD-11. Local full-suite verification is
limited when PostgreSQL is not running. Existing rows created without the JSONB
creation metadata fail closed because their absolute age cannot be established
safely; no schema change was made.
