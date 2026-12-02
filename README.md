# Dayline

Dayline is a self-hosted workspace for working with an AI agent. **Today** shows your day, and the **Inbox** collects what the agent did in the background as cards you approve, edit, snooze or dismiss. Chat, tasks, notes, calendar, CRM and projects sit beside them, and the agent works in all of them through MCP.

Status: **0.1 preview**. One owner per install. The agent runtime is [Talon](https://github.com/thefalconry/talon).

## Run it

You need Docker with Compose, and a key for an OpenAI-compatible model endpoint. Dayline, Talon and PostgreSQL run as one stack. Talon's image is amd64; on a Linux arm64 machine, install amd64 emulation first (`sudo apt install qemu-user-static binfmt-support`). Docker Desktop on a Mac needs nothing.

```sh
git clone https://github.com/Revenue-Architect/dayline.git && cd dayline/deploy/selfhost
cp .env.example .env        # the secrets, the model, and DAYLINE_PUBLIC_URL: the address you'll open
docker compose up -d
docker compose logs -f dayline | grep -m1 "setup code"
```

Open your `DAYLINE_PUBLIC_URL` (http://localhost:4400 by default) and create your account with the setup code. Talon connects itself on the first start.

### https

Installing Dayline as an app and push notifications need https. Point a domain at this machine, then in `.env` set `DAYLINE_DOMAIN` to it, `COMPOSE_PROFILES=https` and `DAYLINE_PUBLIC_URL=https://<your domain>`, and run `docker compose up -d`. Caddy gets the certificate. Behind your own reverse proxy or Tailscale instead, set `DAYLINE_PUBLIC_URL` to that address.

### Forgot the password

```sh
docker compose exec dayline node --import tsx src/cli/reset-password.ts
```

It prints a new password and signs out every session.

### Update

```sh
git pull && docker compose pull && docker compose up -d
```

Migrations run on start, after a `pg_dump` into the `backups` volume.

## Develop

Node 24 and pnpm 12. `pnpm install`, then `pnpm check` and `pnpm test` (the tests run on an embedded PostgreSQL 17, no Docker). Run the server with `cd apps/server && npx tsx --env-file=../../.env src/main.ts` (copy `.env.example`; with `DATABASE_URL` removed and `DAYLINE_EMBEDDED_PG=1`, PostgreSQL runs in-process) and the web app with `cd apps/web && npx vite`. The design lives in `docs/`, starting at `docs/README.md`.

## Licence

Apache-2.0. See [LICENSE](LICENSE), [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).
