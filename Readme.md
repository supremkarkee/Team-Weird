# Setting up and running the skeleton

## First-time setup

1. **Copy the skeleton files into the root of the repository**, next to CONTRIBUTING.md, CLAUDE.md, AGENTS.md and `docs/reference-feature-vehicles.md`.

2. **The mock payment gateway runs as its own Compose service.** It listens on port 4000 inside Docker and reads the shared `GATEWAY_SECRET` from `.env`. Caddy serves its card page on `https://pay.localhost`.

3. **Create your `.env`:**

   ```
   cp .env.example .env
   ```

   Fill in the PostgreSQL user, database and password, and set both database URLs to use the `db` service. Set `SESSION_SECRET` and `GATEWAY_SECRET` to long random strings and `TOKEN_ENCRYPTION_KEY` to 32 random bytes encoded as 64 hex characters. Every developer has their own `.env`; it is never committed. Compose supplies the local HTTPS portal and mock gateway addresses.

4. **Start everything:**

   ```
   docker compose up --build
   ```

5. **Open:**

   | What                             | Address                 |
   | -------------------------------- | ----------------------- |
   | Customer portal                  | https://app.localhost   |
   | Staff portal                     | https://staff.localhost |
   | Emails sent by the app (Mailpit) | http://localhost:8025   |

   Follow [the local TLS setup guide](docs/SETUP.md#trust-the-local-tls-certificate-t-974) before opening the portals. It covers trusting Caddy's public root, hostname setup and Docker smoke checks.

## Everyday commands

| Task                              | Command                                                        |
| --------------------------------- | -------------------------------------------------------------- |
| Start                             | `docker compose up`                                            |
| Stop                              | `docker compose down`                                          |
| Wipe the database and start fresh | `docker compose down -v` then `docker compose up`              |
| Create a migration                | `docker compose run --rm app npm run migrate:create -- <name>` |
| Run migrations                    | `docker compose run --rm app npm run migrate`                  |
| Seed development data             | `docker compose run --rm app npm run seed`                     |
| Run tests                         | `docker compose run --rm app npm test`                         |
| Open a database shell             | `docker compose exec db psql -U garage garage`                 |

## After someone adds a dependency

The container keeps its own `node_modules`, so after pulling a change to `package.json`, rebuild:

```
docker compose up --build --renew-anon-volumes
```

## Notes

- **Everything is local only.** Every published port is bound to 127.0.0.1. Never change that, and never deploy this app.
- **`npm audit` reports moderate issues in `node-pg-migrate`'s dependencies.** It is a development tool that never runs in the app itself, so CI should run `npm audit --omit=dev`.
- **The app answers only on its two configured hosts.** Any other `Host` header gets 400. This is deliberate.
