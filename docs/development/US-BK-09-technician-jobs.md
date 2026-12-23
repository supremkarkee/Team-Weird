# US-BK-09: Technician jobs

W-26 lists only the signed-in technician's assigned bookings, with date and status filters.
The read-only part of W-27 shows one assigned job's vehicle and service information.
The route mapping was confirmed with the task owner and recorded as EC-48 in the discovery log.

## Pages and behaviour

| Route | Access | Behaviour |
| --- | --- | --- |
| `GET /jobs` | Staff portal, TECHNICIAN | Selected day's assigned jobs in start-time order |
| `GET /jobs/:id` | Staff portal, assigned TECHNICIAN | Fresh assignment check; other, missing, malformed or reassigned IDs return 403 |

The staff navigation shows **My jobs** to technicians. The garage-admin dashboard and day
schedule keep their existing routes and permissions. There are no job completion, booking
mutation or payment actions in this change; US-BK-10 owns completion.

The date filter is an ISO calendar date. Missing or empty dates default to today using
PostgreSQL's clock in `garage_config.time_zone` (CFG-01, BR-45). Status accepts the existing
booking statuses; the empty option shows all statuses. Filters combine with AND. Invalid
or repeated values produce a 400 with field feedback. Unknown query fields are discarded:
`technicianId`, `role` or `id` in the URL cannot change the trusted session identity.

Both pages show time, bay, service snapshot, registration and status. Fuel type is prominent
and is read through `vehicles.getForStaff` after checking assignment. Archived vehicles remain
available for historical jobs. For admin bookings, BP-01/BR-46 supplies the vehicle and fuel
information through the escaped admin note. Free text is displayed without attempting to
extract a structured fuel type. Missing fuel information is explicitly labelled unavailable.

## Security and implementation

- Portal and role guards run before the router. The service independently validates the actor.
- List and individual queries always include the session technician's UUID as a SQL parameter.
  Assignment is checked on every request; previously opened links return 403 after reassignment.
- Both responses use `Cache-Control: private, no-store`.
- SQL selects only job fields. The service projects only needed vehicle fields; no balances,
  payment references, tokens, invoices, customer profiles, ownership IDs or VIN enter the views.
- Nunjucks autoescaping covers service names, vehicle text, notes and rejected form values.
- Vehicle/database failures reach the generic error handler rather than appearing as no jobs.
  The shared error handler records denied access; read-only jobs introduce no audit events.
- The GET filter form does not mutate records or put a CSRF token in the URL. Existing POST
  forms, including sign-out, retain the application's synchroniser-token protection.

The implementation stays in `bookings/technician-{routes,validation,service,repository}.js`.
The app imports this router directly, following the existing checkout router's composition
pattern, so the public booking interface remains configuration-free. Existing garage-admin
`bookings.find` and `bookings.get` permissions are unchanged.

The shared `selectField` partial accepts an optional sixth argument mapping values to display
labels. Existing five-argument calls keep their existing behaviour. CSS is scoped to the new
job pages. No migration or dependency is added.

## Tests and evidence

| File | Coverage |
| --- | --- |
| `technician-repository.test.js` | Four tests for assignment parameters, restricted projection, missing records and database clock |
| `technician-jobs.test.js` | Twenty-one service/HTTP tests against real PostgreSQL: ownership, reassignment, filters, roles/portals, fuel and admin notes, escaping, data minimisation, time zone and failures |
| `technician-view.test.js` | Three real Nunjucks tests for prominent safety information, escaping, missing-fuel feedback and shared-field compatibility |

The database tests create an isolated schema on `garage_test`, use only synthetic accounts,
vehicles and bookings, preserve the real table checks, and drop the schema afterwards.
An HTTP test confirms that viewing jobs leaves booking rows unchanged.

Run from the repository root in PowerShell:

```powershell
docker compose up -d db
docker compose run --rm --no-deps app npx --no-install prettier --write "src/modules/bookings/technician-*.js" "src/modules/bookings/tests/technician-*.test.js" src/modules/bookings/validation.js src/app.js src/public/site.css
docker compose run --rm --no-deps app npm run lint
docker compose run --rm --no-deps app npm test -- src/modules/bookings/tests/technician-repository.test.js src/modules/bookings/tests/technician-jobs.test.js src/modules/bookings/tests/technician-view.test.js
docker compose run --rm --no-deps app npm test
git diff --check
```

Before syncing the newer main, the contributor's Docker output confirmed: the full suite passes with 934 tests,
0 failures, 0 skipped and 0 TODOs, including all 28 technician-jobs tests. The changed JavaScript
passes local syntax checks, and `git diff --check` is clean. The contributor also ran
`npm run lint` successfully with no ESLint errors. After resolving the main merge, the full
suite and lint must be rerun. Cross-pair review and green CI remain required before merging.

For a manual check, sign in on the staff portal as a technician, open **My jobs**, select a day
with assigned bookings, change the status filter, and open one service link. Check fuel type
and the admin note on an admin booking. Automated tests exercise reassignment and foreign URLs.

AI assistance was used for implementation, tests and documentation. The contributor must be able
to explain the code during review, as required by CONTRIBUTING.md.
