# Development and production environments

PSEBC Lifts runs as two completely separate copies. Nothing is shared between them: different code branch,
different server, different database, different secrets.

|                     | **Development**                                   | **Production (live)**                         |
| ------------------- | ------------------------------------------------- | --------------------------------------------- |
| Who uses it         | Ajiri, testers, demos for the church              | Church members, drivers, office, safeguarding |
| Git branch          | `develop` (auto-deploys)                          | `main` (auto-deploys)                         |
| Render service      | `psebc-lifts-dev`                                 | the existing live service                     |
| Address             | `https://psebc-lifts-dev.onrender.com` (or `dev.app.princesstreetchurch.org`) | `https://app.princesstreetchurch.org` |
| Neon database       | branch **`dev`** — demo data from `npm run db:seed` | branch **`main`** — real data                 |
| `APP_ENV`           | `development`                                     | `production`                                  |
| Email               | real email through Resend, **dev API key**        | real email through Resend, **prod API key**   |
| Secrets             | its own `JWT_SECRET`, `DATA_ENCRYPTION_KEY`, `JOBS_SECRET`, `RESEND_API_KEY`, VAPID keys | its own (never copied to dev)     |
| Laptop (`npm run dev`) | uses the **dev** database                      | never                                         |
| Tests (`npm test`)  | a local Postgres or a separate Neon `test` branch — the tests wipe it | never                     |

## What protects the live data

The code refuses to mix them up, even if a connection string is pasted in the wrong place:

* **Database stamp.** Each database records which environment owns it (`settings.app_environment`).
  The API checks it on every start, and `db:seed` and `jobs:run` check it too. A development server or a
  laptop pointed at the production database stops with
  *"DATABASE_URL points at the PRODUCTION database, but this server is APP_ENV=development"* — before it
  reads or writes anything.
  * Production stamps its database the first time it starts with `APP_ENV=production`.
  * Development stamps a database only if it is empty. An unstamped database that already has data might be
    production, so development refuses it. If you are certain it isn't, run `npm run db:stamp -- development`.
* **No demo data in production.** `db:seed` refuses a database stamped production, even with `--force`.
* **Tests can't wipe a real database.** The test suites drop every table first; they now refuse any database
  stamped development or production.
* **Separate email keys.** Each environment sends through Resend with its own API key (same verified domain),
  so dev email shows up separately in Resend and a dev key can be revoked without touching the live app.
  Dev only has seeded demo people, so its emails go to them. To catch every dev email in one inbox instead,
  set `EMAIL_REDIRECT_TO` (optional; the subject shows who it was for). Real texts are blocked in development.
* **Visible warning.** Every screen on the development site has an orange *"Development — test data only"*
  strip, so nobody mistakes it for the live app.
* **Separate secrets.** Different `JWT_SECRET` means a login from one site doesn't work on the other;
  different `DATA_ENCRYPTION_KEY` means dev can't read production health notes even if it got the data.

## Setting it up (once)

### 1. Production first — before deploying this change

Add **`APP_ENV=production`** to the live Render service (Environment tab), then deploy. The API now refuses to
start on a deployed server without `APP_ENV`, so do this first. On its first start the live API stamps the
production database. Check the logs for `database stamped as production` and `environment: production`.

Then in the live service → Settings → set **Branch** to `main`.

### 2. Neon: a development branch with no real data

Neon console → the PSEBC project → **Branches → Create branch**:

* Name `dev`, parent `main`.
* Choose **Schema only** (or create it empty). Do **not** copy production data into development: it holds
  members' addresses and health notes, and the church's data protection rules (DPIA) cover the live system
  only. If you ever do copy data by mistake, the stamp makes the dev server refuse it.
* Copy the branch's **pooled** connection string (`-pooler` in the host, `?sslmode=require`).

Fill it with demo data from your laptop (the PRD personas, password `ChangeMe-2026!` or `SEED_PASSWORD`):

```bash
cd apps/api
# .env now has DATABASE_URL = the dev branch, APP_ENV=development
npm run db:migrate
npm run db:seed
npm run db:stamp -- development   # only needed if the branch wasn't empty
```

Optionally create a third branch, `test`, for `TEST_DATABASE_URL` (the tests wipe it every run).

### 3. Render: the development service

Render → **New → Web Service** → the same GitHub repo:

| Setting       | Value |
| ------------- | ----- |
| Name          | `psebc-lifts-dev` |
| Branch        | `develop` (create it from `main` first: `git checkout main && git checkout -b develop && git push -u origin develop`) |
| Region        | Frankfurt |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm start` |
| Health check  | `/api/health` |

Environment — generate **new** values; never copy production's secrets:

```
NODE_ENV=production
APP_ENV=development
NODE_VERSION=22
DATABASE_URL=<Neon dev branch, pooled>
JWT_SECRET=<openssl rand -base64 48>
DATA_ENCRYPTION_KEY=<openssl rand -base64 32>
JOBS_SECRET=<openssl rand -hex 24>
WEB_ORIGIN=https://psebc-lifts-dev.onrender.com
API_URL=http://localhost:4000
RUN_SCHEDULER=true
ENABLED_EPICS=all
REPORTS_SHOW_MEMBER_NAMES=false
NOTIFY_EMAIL_DRIVER=resend
RESEND_API_KEY=<the dev key from Resend>
EMAIL_FROM=PSEBC Lifts (Dev) <lifts-dev@princesstreetchurch.org>
NOTIFY_SMS_DRIVER=console
```

In Resend → API Keys, create two sending-access keys on the same verified domain: `psebc-dev` (goes here) and
`psebc-prod` (goes on the live service). A different `EMAIL_FROM` name makes dev email easy to tell apart.
Optional: `EMAIL_REDIRECT_TO=<your inbox>` sends every dev email to you instead.
For phone alerts, generate a separate VAPID key pair (`npx web-push generate-vapid-keys`).

Optional: a `dev.app.princesstreetchurch.org` custom domain on this service (a CNAME at the DNS host), then
update `WEB_ORIGIN` to match.

### 4. Your laptop

Point `apps/api/.env` at the **dev** branch (`DATABASE_URL`) with `APP_ENV=development`. Never put the
production connection string on a laptop; if it is there, the API now refuses to start.

### 5. GitHub

* Secrets → Actions: add `API_BASE_URL_DEV` and `JOBS_SECRET_DEV` so the 10-minute background checks also run
  on development (`.github/workflows/scheduled-jobs.yml`). Production keeps `API_BASE_URL` and `JOBS_SECRET`.
* Settings → Branches: protect `main` (require a pull request and the CI check) so only reviewed, tested code
  reaches the live app. CI runs on `develop`, `main` and release branches.

## Day-to-day flow

1. Work on a feature branch from `develop`.
2. Open a pull request into `develop`. CI runs; merging deploys to the **development** site.
3. Check it there (or show the church). Nothing on the live app has changed.
4. Pull request `develop` → `main`. Merging deploys to **production**.

Database changes (`npm run db:generate` → new file in `apps/api/drizzle/`) follow the same path: they run on
development first, when it starts, and reach production only when `main` deploys.
