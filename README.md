<div align="center">

# Dayline

**Your AI agent works in the background. Dayline is where its work lands.**

A self-hosted workspace for an AI agent that drafts, prepares and follows up.
Its work arrives as cards you approve, edit, snooze or dismiss.
Agent runtime included. Bring your own model key.

[Install](#install) · [What's inside](#whats-inside) · [How it works](#how-it-works)

[![Release](https://img.shields.io/github/v/release/Revenue-Architect/dayline?include_prereleases&label=release&color=f04b30)](https://github.com/Revenue-Architect/dayline/releases)
[![Licence](https://img.shields.io/badge/licence-Apache--2.0-181818)](LICENSE)
[![Self-hosted](https://img.shields.io/badge/self--hosted-Docker-181818)](#install)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/inbox-dark.png">
  <img alt="Dayline's Inbox: the agent drafted a reply to Maya; approve, edit, snooze or dismiss it" src="docs/assets/readme/inbox-light.png">
</picture>

</div>

## Why Dayline

Chatting with an agent is easy. Trusting it to work while you're away is not: you can't see what it did, and you can't stop what it's about to send.

- **An Inbox for the agent's work.** Meeting prep, drafted replies, promises you made on a call, weekly reports. Each one is a card that waits for you.
- **You approve outward actions.** Anything that sends, posts, deletes or pays outside Dayline goes on a card first. The agent is told to act only after you approve, and only on the payload you saw.
- **Today is one screen.** What's due, what's waiting on you, and what to decide next.
- **Your server, your data.** One `docker compose up`, your own model key, PostgreSQL on your machine, one owner per install. Apache-2.0.

## Install

You need Docker with Compose and a model that supports tool calling: an OpenAI key, or any OpenAI-compatible endpoint (OpenRouter, LiteLLM, Ollama). It runs on Intel and ARM.

```sh
git clone https://github.com/Revenue-Architect/dayline.git && cd dayline/deploy/selfhost
cp .env.example .env
```

Fill in `.env`: three secrets (the command to make each is beside it), your model key and model id. Then:

```sh
docker compose up -d --wait
docker compose logs dayline | grep "setup code" | tail -1
```

Open your `DAYLINE_PUBLIC_URL` (http://localhost:4400 by default) and create your account with the setup code. The agent, [Talon](https://github.com/thefalconry/talon), is part of the stack and connects itself on the first start.

## What's inside

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/today-dark.png">
  <img alt="Today: decisions waiting, overdue tasks, and today's work one card at a time" src="docs/assets/readme/today-light.png">
</picture>

| Screen | What you get |
|---|---|
| **Today** | Your day at a glance: decisions waiting, what's overdue, and today's work one card at a time. |
| **Inbox** | The agent's results as cards: briefings, drafts with editable fields, commitments, reports and alerts. |
| **Chat and Assistant** | Talk with the agent in full screen, or in the Assistant beside your work, where it knows which screen and record you have open. |
| **Tasks, Notes, Calendar** | Your own records, which the agent reads and works in. Google Calendar connects read-only, with your own Google OAuth client. |
| **CRM, Projects, Finance** | People, companies and deals; plans and milestones; invoices and expenses. Switch off what you don't use. |
| **Dashboards** | Ask for a view and the agent builds it from your live data. |
| **On your phone** | Install it as an app over https, with push notifications when something needs you. |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/phone-dark.png">
    <img alt="Dayline on a phone: Today and the Inbox" src="docs/assets/readme/phone-light.png" width="560">
  </picture>
</p>

## How it works

```
 you ── web app / phone ──▶ Dayline ◀── MCP ──▶ Talon (the agent)
                              │                    │
                          PostgreSQL        your model endpoint
```

Dayline is one container: the web app, the API and an MCP server. Talon runs beside it and reaches every module through Dayline's tools, so whatever the agent creates is a record you can open, edit and link. Other MCP clients can connect with a token from Settings.

**Status: 0.1 preview.** The install is tested from scratch in CI, on Intel and ARM. In this preview the approval gate is a rule the agent follows, checked by a one-time code and a payload hash; it is not yet a hard block inside Talon. Expect rough edges, and changes before 1.0.

## Running it

### https

Installing Dayline as an app and push notifications need https. Point a domain at this machine, then in `.env` set `DAYLINE_DOMAIN` to it, `COMPOSE_PROFILES=https` and `DAYLINE_PUBLIC_URL=https://<your domain>`, and run `docker compose up -d`. Caddy gets the certificate. Behind your own reverse proxy or Tailscale instead, set `DAYLINE_PUBLIC_URL` to that address. On Coolify, with https from its own Tailscale node, use `deploy/coolify/docker-compose.yml`.

### The model

`TALON_AGENTS_KEY` and `TALON_MODEL` in `.env` choose the model. Leave `DAYLINE_MODEL_BASE_URL` empty for OpenAI, or set it to another endpoint's `/v1` address. After a change, run `docker compose up -d`. If your endpoint offers several models, switch between them in chat.

### Forgot the password

```sh
docker compose exec dayline node --import tsx src/cli/reset-password.ts
```

It prints a new password and signs out every session.

### Update

From `deploy/selfhost`:

```sh
git pull && docker compose pull && docker compose up -d
```

Migrations run on start, after a `pg_dump` into the `backups` volume.

## Develop

Node 24 and pnpm 12. `pnpm install`, then `pnpm check` and `pnpm test` (the tests run on an embedded PostgreSQL 17, no Docker). Run the server with `cd apps/server && npx tsx --env-file=../../.env src/main.ts` (copy `.env.example`; with `DATABASE_URL` removed and `DAYLINE_EMBEDDED_PG=1`, PostgreSQL runs in-process) and the web app with `cd apps/web && npx vite`. The design lives in `docs/`, starting at `docs/README.md`.

## Licence

Apache-2.0. See [LICENSE](LICENSE), [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).
