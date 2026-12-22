# Shared authentication guards

`attachUser` reads a validated `{ id, role }` from `req.session.user` only when `req.session.portal` matches the resolved request portal. Authentication implementations must set both fields after regenerating the session. `requireRole(...roles)` returns 403 unless the attached user has an allowed role, and throws when the app starts if it is given no roles or an unknown role, so a misspelt role cannot silently lock a route; mount it after portal resolution and `attachUser`. `requireCustomer` and `requireStaff` additionally require the APP and STAFF portal respectively. SUPPORT is reserved and has no staff access in this iteration. `promptCustomerSignIn` (US-PUB-02) goes in front of customer-only routers, after `requirePortal('APP')`: a visitor who is not signed in is redirected to `/login?next=<the page>` for a GET, or to `/login` for anything else, instead of getting 403. The sign-in page accepts `next` only as a same-site relative path. Staff sign in at the staff portal's `/login` with a password and then a 6-digit emailed code (US-AUTH-03, T-33.2); until the code is accepted the session holds only `signInStep` and `holdForSignInCode` keeps it on `/login/code`. These guards do not check account status or ownership; those remain the responsibility of production authentication and services.

## Temporary development sign-in

For a local process only, explicitly set `NODE_ENV=development` and `DEV_SIGN_IN_ENABLED=true`, configure the two local portal hosts, and visit `/__dev/sign-in` on either host. The direct socket peer must be loopback and the host must be localhost or a localhost subdomain. Do not enable this behind a reverse proxy or port forward: a local proxy can make remote requests appear to originate on loopback. Keep the listener and any published ports bound to loopback. The form is CSRF protected, permits only the portal's allowlisted roles, and regenerates the session. Remove this stub when real authentication is implemented in sprint 2/3.

The shared fixture contract is exported from `src/shared/auth-fixtures.js`. It defines these fixed UUIDs and roles: `00000000-0000-4000-8000-000000000001` CUSTOMER, `...0002` TECHNICIAN, `...0003` GARAGE_ADMIN, `...0004` TECH_ADMIN, and `...0005` SUPER_ADMIN. Issue #30's seed script should import this module rather than duplicate the values. Importing it alone never enables the sign-in stub; only the explicit environment checks above do that.

Docker compatibility is not verified end to end here. The planned compose file publishes host port 3000 on `127.0.0.1` but the app listens on `0.0.0.0` inside its container; requests may therefore reach Express with a Docker bridge peer address instead of a loopback socket address. The loopback check deliberately rejects that peer, so the stub may be unavailable through Docker until a dedicated local-only access design is agreed. This restriction is not weakened.

The fictional IDs are UUIDs, but they are not backed by database records yet. Database compatibility remains unverified until issue #30's seed script and Ismail's migrations are tested together against the agreed ERD.

## AI assistance

OpenAI Codex assisted with implementation, security review, tests and documentation for issue #31. Reviewers remain responsible for understanding and verifying the changes under the repository's contribution rules.
