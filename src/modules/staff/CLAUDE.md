# Staff module

## Purpose and ownership

Staff administers staff accounts and roles, reviews security/audit logs and supports the
break-glass super-admin recovery flow. It is owned by Pair 1: Supreme and Ismail.

Relevant stories are US-STF-01 to US-STF-06 and US-SA-01 to US-SA-03. Staff sign-in mechanics
remain in identity (US-AUTH-03 to US-AUTH-05). Apply NFR-SEC-01, NFR-SEC-02, NFR-SEC-03,
NFR-SEC-08, NFR-SEC-10 and the least-privilege rules for staff roles.

## Scope and interfaces

Staff owns creation, disable/re-enable, role changes, password-reset requests made by a tech
admin, log viewing and emergency access. Identity owns passwords, sessions and emailed MFA;
bookings owns booking effects of technician changes; payments owns payment state. Access other
modules only through their `index.js` interfaces.

The published read contract is `listActiveTechnicians({ db })`, implemented by T95.1. It
returns `[{ id, fullName }]` for accounts whose `app_user.role` is `TECHNICIAN` and whose
`app_user.status` is `ACTIVE`, ordered by `fullName` and then UUID. It returns `[]` when no
technician matches and propagates database failures. The optional `db` is the pool or an
existing transaction client. The query selects no email, password hash, recovery code,
session or other authentication fields. Staff administration and break-glass functions
remain pending the owning pair's public contract; do not invent signatures here.

## Rules and testing

Only authorised staff roles may use staff routes. SUPER_ADMIN cannot be created or reassigned by
normal staff, the last tech admin cannot be disabled, and technician changes must invoke the
booking reassignment rules. Log views must enforce their audience and never reveal passwords,
codes, tokens or payment data. Every state change is CSRF-protected and audit/security logged
where the ERD requires it.

Tests must cover US-STF-01 to US-STF-06, US-SA-01 to US-SA-03, role boundaries, portal
separation, CSRF, logging, session revocation and technician-booking coordination. Cross-pair
review and CI are required. AI assistance must be declared. T95.1 used AI assistance to
inspect the issue/specification, draft the least-privilege read contract, and generate tests;
the implementation was reviewed against the repository and specification before verification.
