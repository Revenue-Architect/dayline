<div align="center">

# Dayline

**Your AI agent works in the background. Dayline is where its work lands.**

A self-hosted workspace for an AI agent that drafts, prepares and follows up.
Its work arrives as cards you approve, edit, snooze or dismiss.
Agent runtime included. Bring your own model key.

[Install](#install) · [What's inside](#whats-inside) · [The agent](#a-proactive-agent-included) · [How it works](#how-it-works)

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

### Or let your coding agent do it

Paste this into Claude Code, Codex or another agent with a shell on the machine that will run Dayline:

```text
Install Dayline (https://github.com/Revenue-Architect/dayline) on this machine with Docker Compose,
following its README.

1. Check that Docker with Compose works. If it doesn't, tell me what's missing and stop.
2. Clone the repo and cd into deploy/selfhost. If .env already exists, stop and ask me: never
   overwrite it or regenerate its secrets. Otherwise copy .env.example to .env.
3. Fill POSTGRES_PASSWORD, BETTER_AUTH_SECRET and DAYLINE_MASTER_KEY with the openssl command
   written above each one. Never print the secrets.
4. Ask me for the model id and the endpoint URL (empty for OpenAI; for a model on this machine use
   http://host.docker.internal:<port>/v1). Put them in TALON_MODEL and DAYLINE_MODEL_BASE_URL.
   For the API key, ask whether I'll paste it to you or type it into .env myself as TALON_AGENTS_KEY.
   It can stay empty for a local endpoint that needs no key.
5. Ask me for my time zone (e.g. Europe/Berlin) and set DAYLINE_TIMEZONE. Ask which address I'll
   open Dayline at. For a domain pointed at this machine, set DAYLINE_DOMAIN, COMPOSE_PROFILES=https
   and DAYLINE_PUBLIC_URL=https://<domain>. Otherwise set DAYLINE_PUBLIC_URL to
   http://localhost:4400, or http://<this machine's address>:4400 to open it from another device.
6. Run: docker compose up -d --wait
7. Give me the address and the line from: docker compose logs dayline | grep "setup code" | tail -1
```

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

<table>
  <tr>
    <td width="50%" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/crm-dark.png"><img alt="CRM: open value, deals by stage, what closes in the next 30 days" src="docs/assets/readme/crm-light.png"></picture><br><b>CRM</b>: pipeline, deals closing soon, and deals with no next step.</td>
    <td width="50%" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/calendar-dark.png"><img alt="Calendar: the week with tasks to plan beside it" src="docs/assets/readme/calendar-light.png"></picture><br><b>Calendar</b>: your week, with unplanned tasks ready to plan.</td>
  </tr>
  <tr>
    <td width="50%" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/dashboard-dark.png"><img alt="A dashboard the agent built: open tasks and pipeline charts" src="docs/assets/readme/dashboard-light.png"></picture><br><b>Dashboards</b>: ask for one in chat, and it stays live.</td>
    <td width="50%" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/projects-dark.png"><img alt="Projects: health, phases and target dates" src="docs/assets/readme/projects-light.png"></picture><br><b>Projects</b>: phases, health and what's slipping.</td>
  </tr>
</table>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/phone-dark.png">
    <img alt="Dayline on a phone: Today and the Inbox" src="docs/assets/readme/phone-light.png" width="560">
  </picture>
</p>

## A proactive agent, included

Dayline ships with [Talon](https://github.com/thefalconry/talon), an open-source agent runtime, already wired in. You don't install or connect anything: it starts with Dayline, gets Dayline's tools, and knows how to use them.

What makes it more than a chat box:

- **It reacts to your changes.** Switch on wake for a module in Settings. Then when you give the agent a task, save a note or move a deal, it looks within seconds and acts if there's something to do.
- **It works on a schedule.** Ask for "a briefing every weekday at 8" or "a list of overdue invoices every Friday", and it sets up the job and posts the results to your Inbox.
- **It keeps working on goals.** With the heartbeat on, the agent wakes on its own, works through its goals and posts what it finds. The heartbeat is off by default, since every run spends tokens; turn it on and set how often from the Agent panel.
- **It remembers and learns.** It keeps a memory of you and your work, and saves a skill when it learns a repeatable job. You can see both, and turn skills off, in the Agent panel.
- **It asks before acting outward.** A send, post, delete or payment goes on a card with the exact payload. The agent is told to act only once you approve, and only on that payload. In this preview that's a rule it follows, not a hard block.

Talon runs on your model key: OpenAI, or any OpenAI-compatible endpoint, including a local one.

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
