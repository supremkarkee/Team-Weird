# Local Docker setup

**Start everything:**

   ```
   docker compose up --build
   ```

**Open:**

   | What | Address |
   | --- | --- |
   | Customer portal | https://app.localhost |
   | Staff portal | https://staff.localhost |
   | Mock card page origin | https://pay.localhost |
   | Emails sent by the app (Mailpit) | http://localhost:8025 |

   If your browser cannot resolve the `.localhost` addresses, add these lines to your hosts file (`/etc/hosts` on macOS and Linux, `C:\Windows\System32\drivers\etc\hosts` on Windows):

   ```
   127.0.0.1 app.localhost
   127.0.0.1 staff.localhost
   127.0.0.1 pay.localhost
   ```

## Trust the local TLS certificate (T-97.4)

Caddy issues certificates from a unique local CA. After starting the stack, copy **only its public root certificate** to a location outside the checkout:

```powershell
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$env:TEMP/team-weird-caddy-root.crt"
certutil -user -addstore Root "$env:TEMP/team-weird-caddy-root.crt"
```

On macOS or Linux, export with:

```sh
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt /tmp/team-weird-caddy-root.crt
```

- **macOS:** Import the certificate into Keychain Access and set it to trusted for SSL.
- **Debian/Ubuntu:** Copy it to `/usr/local/share/ca-certificates/team-weird-caddy-root.crt` and run `sudo update-ca-certificates`. On other distributions use the system CA store. If Firefox uses its own store, import the same public root under **Authorities**.

Restart the browser if necessary. Trust only the CA you generated in your own stack. Keep the `caddy-data` volume to retain that CA across restarts. If the volume is removed (including by `docker compose down -v`), remove the old root from your trust store and export the new one before reopening the portals. Never copy out or commit the CA/leaf private keys, key bundles or `.env`.

Compose overrides old HTTP portal origins from `.env` with the HTTPS addresses above for both the app and gateway. Browser checkout stays on `https://pay.localhost` and returns to the HTTPS portal. Server-to-server gateway calls still use `http://gateway:4000` inside Docker; Mailpit and PostgreSQL remain available on loopback. Caddy alone publishes the portal and gateway HTTP(S) ports. Express trusts only Caddy's address (`172.30.97.3`) on the dedicated TLS bridge. Caddy and the gateway join only that bridge; the app also joins the default bridge for PostgreSQL and Mailpit. All three TLS addresses are fixed (`app`: `172.30.97.2`, `caddy`: `172.30.97.3`, `gateway`: `172.30.97.4`), so startup order cannot allocate a peer's address to another container. If `172.30.97.0/29` overlaps another network, change the subnet and all three fixed addresses together; `TRUSTED_PROXY_IP` must always equal Caddy's address.

### Docker deployment checks for teammate verification

If updating from the old TLS network, first run `docker compose down` (without `-v`) to remove the old containers and bridge, then start with the corrected Compose file. This preserves the database and Caddy CA volumes. Do not use `down -v` for this fix.

CI checks the resolved Compose network model and loopback port publication in `tests/compose-tls.test.js`, the actual Caddy redirects in `tests/caddy-redirect.test.js`, and address-specific proxy trust and Secure cookies in `tests/local-tls.test.js`. Full Compose startup, browser trust and the end-to-end workflows through the containers still need verification. Run this checklist on a Docker-enabled machine:

1. Run `docker compose config --quiet`, then `docker compose up -d --build` and `docker compose ps`. Check that only Caddy (80/443), PostgreSQL (5432) and Mailpit (8025) publish ports, all on `127.0.0.1`. Neither Node service should publish 3000 or 4000. Caddy must have only the TLS network, with the fixed address matching `TRUSTED_PROXY_IP`.
2. Trust your public root as above. Run `curl -I "http://app.localhost/login?check=tls"` and `curl -I http://staff.localhost/` (use `curl.exe` on Windows). Expect 308 and a matching HTTPS `Location`, with the path and query preserved. Repeat against `http://pay.localhost/` for the mock gateway.
3. Run `curl -I https://app.localhost/login` and `curl -I https://staff.localhost/` without disabling certificate checks. Check `Strict-Transport-Security: max-age=31536000`. Inspect `Set-Cookie` for `Secure`, `HttpOnly`, no `Domain`, and `SameSite=Lax` on the customer portal / `Strict` on staff. Repeat with `-H "X-Forwarded-Proto: http"` to check that Caddy overrides the supplied value.
4. Apply migrations and seed development accounts if needed. Sign in on each HTTPS portal, including the staff email code from Mailpit. Verify email links target the correct HTTPS portal and sign-out works independently.
5. Create a customer booking and pay the deposit with a mock test card. Confirm the browser opens `https://pay.localhost` without a mixed-content/CSP warning, returns to `https://app.localhost`, and displays the confirmed booking. Check it is visible in the staff portal.

## Everyday commands

| Task | Command |
| --- | --- |
| Start | `docker compose up` |
| Stop | `docker compose down` |
| Wipe the database and start fresh | `docker compose down -v` then `docker compose up` |
| Create a migration | `docker compose run --rm app npm run migrate:create -- <name>` |
| Run migrations | `docker compose run --rm app npm run migrate` |
| Seed development data | `docker compose run --rm app npm run seed` |
| Run tests | `docker compose run --rm app npm test` |
| Open a database shell | `docker compose exec db psql -U garage garage` |

`npm test` always runs against the test database, never your development data. It sets `DATABASE_URL` to `TEST_DATABASE_URL`, brings the test database's migrations up to date, and runs with `NODE_ENV=test`, the same as CI. Your `.env` needs:

```
TEST_DATABASE_URL=postgres://garage:<your POSTGRES_PASSWORD>@db:5432/garage_test
```

The `garage_test` database is created on first start by `docker/postgres/init/01-test-database.sql`. To run one file: `docker compose run --rm app npm test -- tests/mail.test.js`.

## After someone adds a dependency

The container keeps its own `node_modules`, so after pulling a change to `package.json`, rebuild:

```
docker compose up --build --renew-anon-volumes
```

## Notes

- **Everything is local only.** Every published port is bound to 127.0.0.1. Never change that, and never deploy this app.
- **`npm audit` reports moderate issues in `node-pg-migrate`'s dependencies.** It is a development tool that never runs in the app itself, so CI should run `npm audit --omit=dev`.
- **The app answers only on its two configured hosts.** Caddy routes just the listed local names; unmatched hosts do not reach the app.
