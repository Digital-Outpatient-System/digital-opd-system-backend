# Digital OPD System Backend

An Express API for a digital outpatient department, backed by PostgreSQL on Supabase. The current API exposes health and database readiness checks.

## Run locally

You need Node.js, npm, and access to a development PostgreSQL database.

```sh
npm ci
test -e .env || cp example.env .env
```

Set `DATABASE_URL` in your local `.env` to the development database connection URL. The template lists the optional `PORT` and `FRONTEND_URL` settings. This repository already tracks `.env`, so keep local credentials out of commits.

To initialize a fresh development database for OPD work, apply the [initial Supabase migration](supabase/migrations/20261023175209_init_schema.sql) once.

```sh
npm run dev
```

Use `npm start` to run without automatic restarts.

## Verify the server

```sh
curl -i http://localhost:5000/api/health
curl -i http://localhost:5000/api/ready
```

`/api/health` returns HTTP 200 while the API is running. `/api/ready` returns HTTP 200 when PostgreSQL responds and HTTP 503 when it is unavailable. Use your configured port if it differs from 5000.
