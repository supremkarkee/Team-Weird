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
session or other authentication fields. Break-glass sign-in lives in identity; restore
access is below (T-73.4).

Implemented on T-51.3 (staff accounts, US-STF-01 to US-STF-04, W-39, W-40, AD-07, EC-43):

- `routes.js`: `createStaffAccountsRouter({ sendMail })`, mounted by app.js at
  `/staff-accounts` on the staff portal behind `requireRole('TECH_ADMIN')`. app.js imports it
  from `routes.js`, not `index.js`, so `index.js` stays a light read contract for bookings and
  garage. GET `/` is W-39, GET `/new` is W-40, POST `/` creates, and POST `/:id/disable`,
  `/:id/enable`, `/:id/role` and `/:id/password-reset` change one account.
- `accounts-service.js`: every function checks the actor is a tech admin again, refuses their
  own account (403), and refuses SUPER_ADMIN or SUPPORT as a new role (403). Disable, enable
  and role change manage only TECHNICIAN, GARAGE_ADMIN and TECH_ADMIN accounts (anything else
  is a 403). Each change locks the active tech admins, then the target, so two changes cannot
  together leave no active tech admin (409). A 409 is shown as a warning on W-39.
- Logs (ERD §7): every change writes an AUDIT_EVENT on the target (`STAFF_CREATED`,
  `STAFF_DISABLED`, `STAFF_ENABLED`, `STAFF_ROLE_CHANGED` with `{ role: { from, to } }`,
  `PASSWORD_RESET_SENT`). Disable and role change end every session of the target and write
  SESSION_REVOKED; a reset writes PASSWORD_RESET_SENT. Both security events name the tech admin.
- A new staff account has no password: the activation email (T-34) lets them set it.
- BR-34 (T-52.3, #90, EC-47): after disabling a technician, or moving one to another role,
  has committed, `accounts-service.js` calls `bookings.flagForReassignment(technicianId,
undefined, actor, { requestId })` (T-94). Every future CONFIRMED booking of theirs is moved
  to a free technician at the same bay and time (BR-33) or flagged REASSIGNMENT_REQUIRED for
  the garage admin, who sees it on the W-28 dashboard. W-39 tells the tech admin how many
  were moved and flagged. If it fails part-way, the account change stands, some bookings may
  already be handled, only safe metadata is logged (`staff.reassignment_unverified`), and
  W-39 warns the tech admin to ask the garage admin to check. Re-enabling, or moving someone
  into the technician role, gives no bookings back.

Implemented on T-71.4 (log viewer, US-STF-05, W-41, ERD §7, EC-50):

- `logs-routes.js`: `createLogsRouter({ db })`, mounted by app.js at `/logs` on the staff
  portal behind `requireRole('TECH_ADMIN')`, imported from the file directly like the
  staff-accounts router. GET `/` only: there is no write route, so no log entry can be changed
  or removed through the app (US-STF-05 AC2). The tables are append-only as well.
- `logs-service.js`: `viewLogs(query, actor, { db })` checks the tech admin again, picks the
  tab (`security`, the default, or `audit`), validates the filters and reads one page of 50,
  newest first, in the garage time zone from `garage.getSettings` (CFG-01).
- `validation.js`: `securityLogSchema` and `auditLogSchema` (type, user email, from and to
  days, page). An unknown or repeated key is a 400, as on W-30.
- `repository.js`: `findAccountIdByEmail`, `findSecurityEvents` and `findAuditEvents`, SELECT
  only. The user filter is an account ID: `user_id` for security events; the actor or the
  target (`entity_type = 'USER'`) for audit events. `attempted_identifier_hash` is never
  selected. The type lists are `SECURITY_EVENT_TYPES` and `AUDIT_ACTIONS` from `src/shared`.
- An email with no account shows "No account has the email …" and no results (EC-50).
- The tech admin's staff navigation now links Staff accounts and Logs.

Implemented on T-72.4 (payments monitor, US-STF-06, W-42, AD-06, EC-51):

- `payments-monitor-routes.js`: `createPaymentsMonitorRouter({ db, paymentDeps })`, mounted by
  app.js at `/payments-monitor` on the staff portal behind `requireRole('TECH_ADMIN')`. GET `/`
  only: no route refunds, settles or changes anything (AC3). `paymentDeps` is the tests' fake
  gateway, as for the other payment routes.
- `payments-monitor-service.js`: `viewPaymentsMonitor(query, actor, options)` checks the tech
  admin again, then runs `garage.getSettings`, `payments.listTransactions({ limit: 50, offset })`
  and `payments.gatewayStatus` side by side. It passes only the shown fields to the template
  (no booking ID or invoice); a missing gateway reference is a dash. A gateway that is down
  still shows the transactions. No payment SQL and no gateway call here.
- `payments-monitor-validation.js`: the page number only (strict), 1 to `MAX_PAGE` (9999); page
  9999 never links to an older page. `payments-monitor-repository.js`: `databaseNow` for
  "Checked at" (BR-45).
- The tech admin's staff navigation links Payments monitor.
Implemented on T-73.4 (restore access, US-SA-02, W-44, AD-08, EC-52):

- `restore-access-routes.js`: `createRestoreAccessRouter({ sendMail })`, mounted by app.js at
  `/restore-access` on the staff portal behind `requireRole('SUPER_ADMIN')`. GET `/` is W-44;
  POST `/:id/disable`, `/:id/enable` and `/:id/password-reset`.
- `accounts-service.js`: `listRestorableAccounts`, `restoreDisable`, `restoreEnable` and
  `restoreSendPasswordReset` check the super admin again and allow only GARAGE_ADMIN and
  TECH_ADMIN accounts (`RESTORABLE_ROLES`; anything else is a 403). They share
  `applyDisable`, `applyEnable` and `applyPasswordReset` with the tech admin's W-39 changes, so
  the sessions end and the logs are the same, naming the super admin. The last-tech-admin
  guard (AD-07) is the tech admin's only: after a breach the super admin may need to disable
  even the last tech admin.
- The super admin's staff navigation is only Restore access. Sign-in is in identity.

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
