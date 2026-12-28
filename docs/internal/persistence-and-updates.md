# Persistence, migrations, JSON import, backup, updates

## Schema and migrations

- `db/migrations/NNN_*.sql` run in the order of `db/migrations/order.txt` (`db.migrate()`, each file in one transaction with its record). **Add a new file, put its name at the bottom of `order.txt`; never edit a shipped file or reorder the list.** The number is only part of the name.
- **Tracked by file name** in `schema_migration_files` (`name`, `seq` = order it ran in, `applied_at`). To see a server's history: `SELECT * FROM schema_migration_files ORDER BY seq`. `schema_migrations` (numbers) is still written so an older version can start after a rollback; nothing else reads it.
- **Why not numbers:** the fork and upstream used the same ones, and a database silently skipped the other side's file (`013_agency_id`: agency saves failed). `018` and `019` repeat files skipped that way.
- **Conversion** (`ensureMigrationTables`, once per database): the ten files in `KNOWN_BY_NUMBER` (`001_init.sql` to `010_user_portal_status.sql`, exact names) are taken over from `schema_migrations`; every other file runs once more, because their numbers don't say which file ran. Table and conversion are one transaction. Only `migrate()` creates the table.
- **After an upstream merge:** `tests/migrationOrder.test.js` names files missing from `order.txt`. Add them at the bottom in upstream's order, check that they don't clash with tables the fork changed, and that they are safe to run twice (a database that already ran one under number tracking repeats it). A file that is missed anyway runs last, with a warning.
- Web runs `migrate()` under advisory lock `738204`; the worker only calls `db.waitForSchema()` (blocks until every file is recorded, 120 s timeout). A migration that is slow or fails keeps the worker waiting.
- Use `IF NOT EXISTS` / idempotent SQL; a half-applied deployment must be re-runnable.
- Postgres 18 image; data volume `tak_portal_pg`; host port `127.0.0.1:47193`.

## pgCache pattern

Many "document" features store whole collections as rows but are read synchronously from memory:

- `pgCache.hydrate()` loads all tables into `pgCache.caches.*` at startup (web and worker each hold their own copy).
- `pgCache.replaceAgencies / replaceTemplates / replaceRegions / replaceLocks / replaceUserRequests / replaceMutualAid / replacePermissionOverrides / replaceAutoCreate* / replaceChannelPatches / replaceLocators / replaceGeofences / replaceMou*` update the in-memory copy **and** persist to Postgres.
- Consequence: **a change made in one process is not visible to the other until it rehydrates.** Web-only writes of cached collections are fine for web readers; if the worker needs the data, read it from Postgres (as the outbox does) or make sure `hydrate`/refresh covers it. Check before adding worker logic that reads a `pgCache` collection that web mutates.
- **Trap: `replaceAgencies` rewrites the whole table** (`persistAgenciesSql`: `DELETE FROM agencies` then re-INSERT every cached agency). A column filled only by a DB default would get a new value on every save. The agency `id` therefore lives on the object (`rowToAgency` reads it, `agencyToRow` keeps it out of `extra`, the INSERT writes it) and is assigned in JS (`ensureAgencyId`/`ensureAgencyIds`). The column default only covers inserts that bypass pgCache (backup restore of an old backup). Any new agency column that must stay stable needs the same treatment.
- **Trap: delete-all + insert replaces race.** Two overlapping replaces of the same table (same process, or web and worker) can both pass `DELETE` under READ COMMITTED and then insert the same primary key (`23505`). Replaces that are fired often take a per-table advisory xact lock, queue in-process writes on a snapshot, dedupe ids (later wins) and use `ON CONFLICT (id) DO UPDATE`: channel patches (`738202`, `enqueueChannelPatchWrite`) and mutual aid (`738203`, `enqueueMutualAidWrite`, #255). Lock ids `738201`–`738204` are taken.
- **Agency saves:** `agencies.service save()` logs a failed write and carries on (the change is then only in memory and is lost on restart). `saveDurable()` waits for the database and rejects; `createAgencyFromPayload` uses it, takes the agency back out of memory on failure and reports the create as failed. Writes run one at a time (`agenciesPersistChain`).
- **Trap: `persistCatch` returns a promise that rejects.** It logs, but a fire-and-forget caller (`mutualAid.store.save`) leaves the rejection unhandled and Node exits. `replaceMutualAid` and `replaceChannelPatches` never reject; do the same for any new replace whose callers don't await.
- Backup restore keeps the current `id` of an agency that already exists here (matched by suffix) and uses the backup's id only for new agencies (`prepareAgencyRowsForRestore` in `backup/import.js`).
- Services that used to read `data/*.json` still carry stub constants (`FILE = null`, no-op `ensureDirExists`); they are legacy shims, not live file paths.

## One-time JSON → Postgres import (`jsonImport.service.js`)

Older installs kept `data/*.json`. On first start of a new version web runs `run()` under advisory lock `738201`: for each file in `IMPORT_FILES` (regions, agencies, templates, permission overrides, auto-create ledgers, user requests, mutual aid, geofences, locators, channel patches, MOU files, audit log) it imports in a transaction, records the result in `json_import_runs`, and moves the file to `data/migrated/<name>.<stamp>.json` (`retireFile`). Progress is in `json_import_progress` (phase `idle|running|failed|complete`).

- While `phase` is `running` or `failed`, `migrationGate` returns 503 (HTML `/migration` page or JSON `migration_in_progress`), and the worker blocks in `waitForImportComplete`.
- `retry`, `restoreLatestBackups`, `startRerunFromBackup`, `inspectLegacySources` back the legacy-import API (`routes/settingsLegacyImport.routes.js`, `/api/settings/legacy-import/status|rerun`). The Settings → Portal Database panel for it was removed in 2.1.9; the routes stay for manual recovery.
- Adding a new JSON-backed feature now means a table + `pgCache` entry, not a new JSON file. Only extend `IMPORT_FILES` when migrating a file that exists in shipped releases.

## Backup and restore (`services/backup/`, worker-driven)

UI → `routes/settingsBackup.routes.js` creates a `portal_jobs` row (`kind` `backup_export` | `backup_import`). The worker's 1 s `backup.runOnce()` claims one job at a time (`claimNext`), runs `export.js` / `import.js`, reports progress, and stores the artifact (`artifactAbs`).

- `catalog.js` defines categories and settings sub-categories, and `SECRET_SETTINGS_KEYS` (tokens, passphrases, SMTP/SMS keys, `MUTUAL_AID_ENCRYPTION_KEY`, …). Secrets are excluded unless `includeSecrets`. **Any new secret setting must be added to that list** so it is redacted and handled correctly.
- Archives can be encrypted: magic `TAKBACKUP1`, scrypt (N=16384) key derivation + AES-GCM (`crypto.js`).
- Import modes and `dryRun`; `authentik.js` in that folder re-creates directory objects. During import `directorySync.pauseInboundSnapshot()` stops sync; always resume in `finally`.
- `redactOptions` strips passphrases from job rows returned to clients.

## Settings storage

`data/settings.json` (template `settings.example.json`), read through `settings.service.js` (mtime-cached; web and worker each cache, so `cryptoSecrets` re-reads from disk). `saveSettings/updateSettings/collectBodySettings` back the Settings page. Deprecated keys are stripped on read (`DEPRECATED_KEYS`). When adding a setting: add to `settings.example.json`, the Settings view/route, the backup catalog (and secret list if sensitive), and read it with `env.getString/getBool/getInt`.

## Updates and versions

- `./takportal update`: stable installs check out the highest sane semver GitHub Release tag; with `BETA_MODE=true` in settings it checks out `main`. `.env` is preserved across the update; the script may re-exec itself if the updater changed.
- Worker `writeAppUpdateMeta` (15 min) stores latest stable release in `app_update_meta`; web copies it into `app.locals.APP_*` for the sidebar update badge. Pre-release tags are ignored.
- Release tagging is manual (see `AGENTS.md`).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Whole site shows `/migration` | JSON import running or failed | Settings legacy import page, `json_import_progress.error` |
| Worker logs "Timed out waiting for migrations: ..." | web has not applied the named files | start web, check migration error |
| Log `[settings] settings.json exists but does not parse` | file damaged (cut short, bad edit); loader serves template defaults in memory and does NOT rewrite it (rewriting lost `MUTUAL_AID_ENCRYPTION_KEY`, #213) | restore `data/settings.json` from backup, then restart |
| Data saved on web not seen by worker jobs | worker `pgCache` is stale | read from Postgres in worker code |
| Log `agencies persist failed: column "id" of relation "agencies" does not exist`; new agencies vanish on restart, user creates fail | database recorded migration 13 before `013_agency_id` existed and skipped it | update to a version with migration 019; agency changes made since are lost and must be redone |
| Backup job stuck `running` | worker crashed mid-job | restart worker; inspect `portal_jobs` |
| Worker crash-loops: `[pg-cache] mutual-aid persist failed: duplicate key ... mutual_aid_pkey` then a stack trace | overlapping mutual-aid saves raced (delete-all + insert), and the rejection was unhandled (#255) | fixed by the lock/queue/upsert in `persistMutualAidSql`; older versions: delete the deployment, or restart once saves settle |
| Inbound sync paused after backup | `resumeInboundSnapshot` skipped | restart worker, fix the missing `finally` |

## Where the code lives

`services/db.js`, `db/migrations/`, `services/pgCache.js`, `services/jsonImport.service.js` + `jsonImport.files.js`, `services/backup/*`, `routes/settingsBackup.routes.js`, `routes/settingsLegacyImport.routes.js`, `services/settings.service.js`, `services/cryptoSecrets.js`, `takportal`, `services/appVersion.service.js`, tests `jsonImport*`, `backup*`.
