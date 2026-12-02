# Backups and restore

Dayline stores its application state in PostgreSQL 17 (`postgres` in `docker-compose.yml`), and encrypts every stored secret with `DAYLINE_MASTER_KEY`.

## Back up `DAYLINE_MASTER_KEY` separately

Save `DAYLINE_MASTER_KEY` in a separate password manager or offline secret store, outside the server.

Every secret in the `secrets` table (runtime credentials, Web Push VAPID keys, integration tokens) is encrypted with AES-256-GCM under `DAYLINE_MASTER_KEY`. A database dump without the matching `DAYLINE_MASTER_KEY` cannot decrypt any stored secret after a restore.

## Automatic pre-migration snapshots

In `docker-compose.yml`, the `dayline` service mounts the named `backups` volume at `/backups` and sets `DAYLINE_BACKUP_DIR=/backups`.

On startup, if at least one SQL migration is pending, Dayline runs `pg_dump --format=custom` before applying any migration:

- Location inside the `dayline` container: `/backups/dayline-<UTC-timestamp>-before-<first-pending-migration>.dump`
- Retention: the 5 newest pre-migration `.dump` files are kept; older ones are deleted after a new snapshot succeeds.
- Failure rule: if `pg_dump` fails, Dayline exits with an error and applies no migrations.

List or copy an automatic snapshot onto the host:

```sh
docker compose exec -T dayline ls -lh /backups
docker compose cp dayline:/backups/<snapshot>.dump ./<snapshot>.dump
```

## Take a manual backup

From the `postgres` container:

```sh
docker compose exec -T postgres pg_dump -U dayline -d dayline --format=custom > dayline-$(date -u +%Y-%m-%dT%H-%M-%SZ).dump
```

Or from the `dayline` container (which includes `postgresql-client-17`) into `/backups`:

```sh
docker compose exec -T dayline sh -c 'pg_dump --format=custom --dbname="$DATABASE_URL" --file="/backups/manual-$(date -u +%Y-%m-%dT%H-%M-%SZ).dump"'
```

Copy manual dumps off the host onto separate storage.

## Restore into a stopped Dayline

1. Stop `dayline` so nothing writes to the database or holds open connections while restoring:

   ```sh
   docker compose stop dayline
   ```

2. Confirm `DAYLINE_MASTER_KEY` in the deployment environment matches the key that was active when the dump was taken.

3. Restore the custom-format dump into the running `postgres` container:

   ```sh
   docker compose exec -T postgres pg_restore --clean --if-exists --no-owner --no-privileges -U dayline -d dayline < dayline-backup.dump
   ```

4. Start `dayline` again:

   ```sh
   docker compose start dayline
   ```

5. Check `/healthz` and `/readyz` to confirm the server and database are up.
