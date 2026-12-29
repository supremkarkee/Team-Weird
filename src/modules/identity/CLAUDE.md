# Identity module

## Purpose and ownership

Identity provides customer and staff authentication, sessions, email verification, MFA and
password recovery. It is owned by Pair 1: Supreme and Ismail.

Relevant stories are US-AUTH-01 to US-AUTH-08, with staff MFA and activation in US-AUTH-03 and
US-AUTH-04. It also implements NFR-SEC-04, NFR-SEC-05, NFR-SEC-06, NFR-SEC-07, NFR-SEC-08,
NFR-SEC-09 and NFR-SEC-10 where those controls concern authentication.

## Scope and interfaces

Identity owns credentials, session rotation and revocation, email-token flows, role attachment
and sign-out. Accounts owns customer profile changes; staff owns staff administration. Other
modules consume identity only through its public `index.js`.

Implemented on PR #43 (authentication guards):

- `attachUser(req, res, next)` attaches a validated session identity.
- `requireRole(...roles)`, `requireCustomer` and `requireStaff` enforce role and portal access.
- The temporary development sign-in stub from PR #43 was removed in T-38.2. Tests sign in with
  `signInAs` from `tests/helpers/sign-in-as.js`.

Implemented on T-28.1 (registration and email verification):

- `createRegistrationRouter({ sendMail })` serves `/signup` and `/verify-email` (W-02, W-03).
  `app.js` mounts it behind `requirePortal('APP')`; tests pass a fake `sendMail`.

Implemented on T-29.1 (customer sign-in and sign-out):

- `createSignInRouter({ securityLog })` serves `/login` and `/logout` (W-04). Sign-in checks the
  password with Argon2id, locks the account after 5 failures in a row for 15 minutes (AD-02),
  regenerates the session and logs LOGIN_SUCCESS, LOGIN_FAILED and LOCKOUT. Sign-out revokes the
  session row through the session store.

Implemented on T-31.1 (sign-in prompt and safe return, US-PUB-02):

- `promptCustomerSignIn` (in `src/shared/auth.js`) sends a signed-out visitor on a customer-only
  page to `/login?next=<the page>`. `safeReturnPath(value)` in `return-path.js` accepts only a
  same-site relative path; anything else (another website, `//host`, backslashes, control
  characters, `/login`, `/logout`) is ignored and the customer goes to the default page.

The staff login, MFA and reset exports remain pending until
the identity implementation publishes them. Do not present guessed function signatures as a
contract.

T-73.4 break glass (US-SA-01, US-SA-03, W-43, W-45, AD-09, AD-14, EC-52):

- The super admin signs in at `/login` like other staff (`staff-sign-in-service.js`), but the
  code goes to `BREAK_GLASS_EMAIL` (config, passed to `createStaffSignInRouter`; tests pass
  `createApp({ breakGlassEmail })`), never to the account's email. No code is sent if it is
  missing or any garage admin's or tech admin's email (`isAdminMailbox`).
- An accepted code sets `signInStep = { userId, stage: 'RECOVERY' }`, still with no user, and
  `holdForSignInCode` allows only `/login/recovery-code` and `/logout`. `break-glass.js`
  `confirmRecoveryCode` checks the offline code (Argon2id, `recovery_code_hash`). Any wrong or
  missing factor gives the generic message, counts toward AD-02 and ends the attempt.
  Success logs BREAK_GLASS_LOGIN and goes to `/restore-access` (staff module).
- At sign-out the super admin's session ends, then `replaceRecoveryCode` stores a new hash and
  W-45 shows the new code once. If the replacement fails, the old code still works.
- `scripts/break-glass-new-code.js` (`npm run break-glass:new-code`) sets a new code and
  prints it once: for the first code, since the seed's is random and unknown.
- The recovery code is never logged, emailed, kept in the session or put in a URL.

## Rules and testing

Session IDs rotate at sign-in, are portal-scoped and are never exposed. The development stub is
fail-closed outside explicitly enabled local development. Passwords and emailed codes are
Argon2id/hash-only, CSRF protects state changes, and authentication responses remain generic.
Tests must cover every US-AUTH acceptance criterion, session fixation/rotation, role and portal
separation, CSRF, rate limits and the local-stub restrictions. Cross-pair review and CI must
pass before merging.

AI assistance must be declared in implementation documentation and every exported line must be
understood by reviewers.

Implemented on T-33.2 (staff sign-in with an emailed code, US-AUTH-03, W-22, W-23):

- `staff-sign-in-service.js`: `startStaffSignIn`, `resendSignInCode`, `confirmSignInCode`.
  Password then a 6-digit code (Argon2id hash in `email_token`, 10 minutes, single use, a new
  one cancels the old). Wrong codes count toward the AD-02 lockout; only an accepted code
  clears the count. TECHNICIAN, GARAGE_ADMIN and TECH_ADMIN only: the super admin waits for
  break glass (US-SA-01, T-73.4).
- `staff-sign-in-routes.js`: `createStaffSignInRouter` (`/login`, `/login/code`,
  `/login/code/resend`, `/logout` on the staff portal) and `holdForSignInCode`, which keeps a
  half-signed-in session (`signInStep`, no `user`) on the code page (AC5, MS-APP-12).

Implemented on T-34.2 (staff activation, US-AUTH-04, W-24):

- `activation-service.js`: `sendStaffActivation(userId, { sendMail })` (published for T-51.3)
  emails a 72-hour, single-use link (`STAFF_ACTIVATION`, hash only). EC-36: a new link cancels
  any older open one in the same transaction. `activateStaffAccount` sets the password (AD-01)
  and uses up the link in one transaction, then logs PASSWORD_CHANGED. No role checks in the
  link functions (T-51 decides who gets a link); a disabled account cannot use one.
- `activation-routes.js`: `/activate` on the staff portal. Opening the link does not use it up.

Implemented on T-35.2 (customer password reset, US-AUTH-08, W-05, W-06):

- `createPasswordResetRouter({ sendMail, securityLog })` serves `/forgot-password` and
  `/reset-password` on the customer portal. Everyone sees the same confirmation; only ACTIVE
  customers are emailed a link (30 minutes, single use, hash only). A new request cancels older
  links. The GET only shows the form; the token is used up on the POST (mail scanners open
  links). A reset clears a lockout (EC-34), verifies an unverified email (EC-35), cancels every
  open reset link and ends every session, and logs PASSWORD_CHANGED. Requests are limited to
  5 per hour per IP and 3 per hour per email (AD-10).
- The reset-token functions in `repository.js` check only the link, never the role, so T-51
  (US-STF-04) can reuse them for staff.
- `endOldCredentials(userId, { db })` (exported) cancels open reset links and ends every
  session. T-36 (US-AUTH-07) must call it whenever a password changes.

Implemented on T-36.2 (change password, US-AUTH-07, W-20):

- `change-password-service.js`: `changePassword(userId, { currentPassword, newPassword })`
  checks the current password (REAUTH_FAILED if wrong), then in one transaction saves the
  new Argon2id hash (AD-01) and calls the shared `endOldCredentials` (T-35.2): open reset
  links cancelled, every session ended. PASSWORD_CHANGED is logged for the portal.
- `change-password-routes.js`: `/change-password` on both portals (EC-40), behind the
  portal's sign-in guard. After the change this browser gets a fresh session, so only the
  other devices are signed out.

Implemented on T-37.2 (rate limits, NFR-SEC-05, AD-10, EC-39):

- Customer and staff `POST /login`: 20 per minute per IP, then 5 per minute per account (the
  trimmed, lower-cased email). Each portal's router has its own counters.
- `POST /signup`: 5 per hour per IP. `POST /verify-email/resend`: 5 per hour per IP, then 3 per
  hour per email, counted whether or not the account exists.
- Staff `POST /login/code/resend`: 20 per hour per IP, then 3 per 10 minutes per account, keyed
  on `req.session.signInStep.userId` (the form has no email). Entering the code has no limiter:
  wrong codes count toward the AD-02 lockout.
- The per-IP limiter always comes first. `createRegistrationRouter` now needs `securityLog`.
- Limiter counts live in each app instance, so route tests create a new app in `beforeEach`.

Implemented on T-49.3 (email change, US-ACC-02; the flow and pages are in accounts):

- `email-change.js`, exported through `index.js` for the accounts module:
  `checkCurrentPassword(userId, password, { securityLog, request })` (true or false; a wrong
  one logs REAUTH_FAILED and, like EC-40, does not count toward the lockout),
  `isEmailInUse(email, { db })`, `createEmailChangeToken(userId, newEmail, { db })` (cancels
  any open EMAIL_CHANGE link, stores the new one with `pending_email`, 24 hours, returns the
  raw token) and `confirmEmailChange(token, { db })` (copies `pending_email` into USER.email
  and uses up the link; returns `{ userId, oldEmail, newEmail }`, or nothing if the link is no
  good or the address was taken meanwhile, decided by the unique constraint under a savepoint).
- The EMAIL_CHANGE token functions in `repository.js` check only the link, never the role.
- `endOldCredentials` now also cancels open EMAIL_CHANGE links (EC-45, MS-APP-15), so a
  password change or reset cancels a pending email change.

Implemented on T-51.3 (tech admin password reset, US-STF-04, EC-43):

- `prepareAdminPasswordReset(userId, { db })` (exported) runs inside the caller's
  transaction: it removes the current password (`password_hash` set to NULL, so it stops
  working at once), calls `endOldCredentials`, and makes a new 30-minute reset link with the
  T-35 token functions (a new link cancels older ones). It returns `{ deliver({ sendMail }) }`;
  call `deliver` after the commit. It returns `{ sent }` and never logs the address or link.
  Customers get the link on the customer portal, staff on the staff portal. The caller (staff)
  checks who may be reset and writes the logs.
- `createStaffPasswordResetRouter({ securityLog })` (exported) serves W-06 `/reset-password` on
  the staff portal. There is still no staff `/forgot-password`: staff ask the tech admin.
- `resetPassword` now takes the portal, and each portal accepts only its own accounts' links:
  a customer link opened on the staff portal (or the other way round) is an invalid link. A
  successful reset still clears the lockout (EC-34) and logs PASSWORD_CHANGED for the portal.

Implemented on T-50.3 (delete account, US-ACC-03, EC-46), in `account-deletion.js` and
exported for the accounts module:

- Deletion uses `checkCurrentPassword` from `email-change.js` (T-49.3) for the password check.
- `lockUserForDeletion(userId, { db })` locks the USER row and returns `{ role, status }`.
- `anonymiseCustomerUser(userId, { db })`, in the caller's transaction: the email becomes
  `deleted-<id>@deleted.invalid` (still unique; the real address can register again), the
  password hash is removed, status DELETED, verification and lockout cleared, every open email
  link cancelled and any pending new email forgotten, and every session ended. Only an ACTIVE
  customer is changed; it returns false otherwise.

Session expired (US-AUTH-06, W-46):

- The server ends sessions: `shared/session-store.js` holds the idle and absolute limits. The cookie
  lasts the absolute limit only so the browser can still say which session it had.
- `noteExpiredSession` (mounted before express-session) sets `req.sessionExpired` when a signed-in
  session ran out of time. The session is still refused. `requireRole`, `promptCustomerSignIn`, the
  staff home page and `refuseExpiredPost` (before the CSRF check) then show W-46 with 401. Public
  pages open as usual, and sessions ended for another reason are not called inactive.
