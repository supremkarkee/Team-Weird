# W-29: Day schedule

Implements the day-schedule screen from the Wireframe checklist (US-BK-11 and US-BK-12).
It shows bays against time for one selected day, with the assigned technician, service
snapshot and status on each booking. This is a read-only screen.

## Using the screen

Sign in as a garage administrator on the staff portal and follow **Day schedule**, or open
`/schedule`. Choose a date and select **Show day**. For example, `/schedule?day=2099-01-05`
selects that date; it does not create sample bookings.

- An omitted or empty date defaults to today using PostgreSQL's clock in the garage time zone
  (CFG-01, BR-45). Booking instants are displayed in that same time zone, including summer time.
- Opening hours and active bays come from the garage module. A closure date or a weekday outside
  `operatingWeekdays` displays **Closed** and the closure reason where one exists.
- Open days with no bookings retain the bay/hour grid and show an empty-state message.
- Booking cells span their time interval. Adjacent bookings can share a row; overlapping
  historical records get separate rows so neither record is lost. The view includes cancelled
  and expired bookings and labels their statuses.
- Bookings referencing a retired bay or times outside current hours remain visible. Retired
  bays are labelled **No longer active**.

## Implementation

| File | Responsibility |
| --- | --- |
| `operations/routes.js` | Render the page or a date field error |
| `operations/validation.js` | Validate the optional ISO calendar date; reject repeated or malformed dates |
| `operations/service.js` | Check the actor, determine open/closed state and read module interfaces |
| `operations/repository.js` | Parameterised database-clock query for the default day |
| `operations/schedule-grid.js` | Convert booking summaries into bay rows and time spans |
| `operations/views/day-schedule.njk` | Escaped HTML using the shared staff layout and partials |

`app.js` mounts the router behind `requirePortal('STAFF')` and
`requireRole('GARAGE_ADMIN')` and adds the staff navigation link for that role. Other staff
roles cannot use it; the customer portal does not expose it. The service repeats the role
check before reading any data, and ignores unrecognised query fields through schema validation.

All business data comes through existing public module interfaces:

- `garage.getSettings`, `garage.listActiveBays`, `garage.listClosedDays`
- `bookings.find` with the selected date as both `fromDay` and `toDay`
- `staff.listActiveTechnicians`

The existing staff contract returns active technicians only. For a historical assignment
whose technician is no longer returned, the screen shows **Technician no longer active**.
It cannot show that person's name without an agreed staff interface change.

The view model excludes customer contact details, registration, admin notes, balances and
payment data. Names and closure reasons use Nunjucks autoescaping. No new database tables,
migrations, dependencies, booking actions or audit events are introduced.

The shared `textField` macro accepts an optional input type (default `text`). The shared
`dataTable` macro accepts a Nunjucks caller block for row headings and booking spans; existing
table calls retain their original behaviour. CSS is scoped to the schedule and supports
horizontal scrolling without inline styles or JavaScript.

## Tests and verification

The database tests use synthetic data in a separate schema on `garage_test`, copy the real
table constraints, and drop that schema afterwards. Busy-day fixtures use different technicians
for simultaneous jobs. They exercise the full app, real sessions, public module reads and
Nunjucks rendering, and check that reading the schedule leaves booking rows unchanged.

| Test file | Coverage |
| --- | --- |
| `operations/tests/schedule-grid.test.js` | Busy/empty grids, spans, adjoining/overlapping records, time zone, historical bays/hours, restricted view data, database clock |
| `operations/tests/schedule-view.test.js` | Actual busy/closed templates, escaping and compatibility of existing shared macro calls |
| `operations/tests/day-schedule.test.js` | Busy/closed/empty HTTP responses, default day, invalid inputs, role and portal restrictions, escaping and overlapping history |

Run from the repository root in PowerShell:

```powershell
docker compose up -d db
docker compose run --rm --no-deps app npx --no-install prettier --write src/modules/operations src/app.js src/public/site.css docs/development/W-29-day-schedule.md
docker compose run --rm --no-deps app npm run lint
docker compose run --rm --no-deps app npm test -- src/modules/operations/tests/schedule-grid.test.js src/modules/operations/tests/schedule-view.test.js src/modules/operations/tests/day-schedule.test.js
docker compose run --rm --no-deps app npm test
git diff --check
```

Verification from the contributor's Docker output: the full suite passes with 900 tests,
0 failures, 0 skipped and 0 TODOs, including all 23 W-29 tests. `git diff --check` is clean.
The printed audit errors come from passing tests that deliberately exercise failure and rollback.
The contributor also ran `npm run lint` successfully with no ESLint errors. CI and review from
another pair remain required before merging.

AI assistance was used for implementation, tests and documentation. The contributor must be
able to explain the code during review, as required by CONTRIBUTING.md.
