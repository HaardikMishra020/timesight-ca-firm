# Operations runbook

Commands run from `apps/api` unless stated. `DATABASE_URL` comes from the ignored `.env` file or
the deployment's secret store. Nothing here prints email content, names in bulk, keys or tax IDs.

## What to back up

PRD 7 asks for a daily backup of the database and the raw email store, with a 24-hour recovery
point. There are three parts, and all three are needed:

1. **PostgreSQL**: `pnpm db:backup` (below).
2. **Object store** (`OBJECT_STORE_DIR`): encrypted raw emails and attachments. Copy the directory
   with the storage provider's own snapshot or `rsync`; files are never overwritten, so an
   incremental copy is safe.
3. **Encryption keys** (`ACTIVE_KEY_ID`, `ENCRYPTION_KEYS_JSON` or the KMS key): kept in the secret
   store, never next to the backups. Gmail tokens, AI keys, PAN/GSTIN and stored files are useless
   without them. Keep retired keys until `pnpm rotate-keys` has re-encrypted everything.

## Database backup

```
pnpm db:backup -- --out /secure/backups/timesight-2026-12-08.dump
pnpm db:backup -- --docker timesight-postgres-1 --out ...   # when pg_dump is not installed locally
```

This writes a `pg_dump` custom-format archive (mode 0600) and a `.manifest.json` next to it. The
manifest holds row counts per table, the applied migrations, the confirmed minutes and an entry
checksum, plus the archive's SHA-256. If the database changes while the dump runs, the backup is
rejected; run it again in a quiet window. `backups/` is git-ignored. The archive holds firm data:
store it only in the firm's backup storage.

## Restore and drill

```
pnpm db:restore -- --in /secure/backups/x.dump \
  --target "$RESTORE_URL" --confirm timesight_restore --create   # RESTORE_URL ends in /timesight_restore
```

- **Before anything is written:** the restore checks the archive against its manifest checksum and
  refuses a mismatch. It also refuses the source database unless `--same-database` is given.
- **Roles:** roles are not part of a dump, so it recreates the `timesight_reporting` role and
  membership.
- **Restore:** runs `pg_restore --clean --single-transaction`.
- **Checks afterwards:** it compares counts, migrations, confirmed minutes and the entry checksum
  with the manifest, and confirms that the reporting role can read `reporting_entries`.

**Drill:** restore into a scratch database, as below. CI does the same on every run with seeded
demo data (`.github/workflows/ci.yml`).

```
docker exec timesight-postgres-1 psql -U timesight -d postgres -c "DROP DATABASE timesight_restore_drill"
```

**Real recovery:** stop the API and worker first, restore over the production database with
`--same-database`, then restore the object store snapshot from the same time. Then start the
worker. Gmail resumes from the stored history cursor; messages that arrived after the backup are
fetched again and deduplicated by Gmail message ID.

## Stuck work and worker recovery

The worker (`pnpm worker`) is safe to kill at any point:

- **Gmail jobs:** a job left `running` for over 15 minutes is put back to `ready` by the sweep on
  the next pass. After the maximum attempts it becomes `failed` with `GMAIL_JOB_STUCK`. Tested in
  `test/gmail-ingestion.int.spec.ts`.
- **Queued emails:** these are claimed with a 15-minute lease (`processing_available_at`). An email
  whose worker died is picked up again when the lease ends. Tested in
  `test/email-processing.int.spec.ts`.
- **Object deletions** owed after email deletion retry with backoff. `GET /emails/cleanup` lists
  what is still owed.

Admins see stuck or failed work on the **Mailbox** tab. A banner appears on every screen when
Google needs the mailbox reconnected or messages failed. `GET /gmail/health` returns the same
data for monitoring.

## Secret scan (public repository)

```
pnpm secret-scan            # tracked files
node scripts/secret-scan.mjs --staged
```

This flags private keys, cloud and AI provider keys, Google tokens, database URLs with passwords,
key or secret values in config, tracked `.env` files, and PAN/GSTIN-shaped values. Known synthetic
test values are allow-listed in the script. It reports file, line and rule only, and runs first
in CI.

`test/release-gate.int.spec.ts` checks the running API. It seeds a Gmail token, an AI key,
PAN/GSTIN and email text, then calls every read endpoint. None of those values may appear in a
response, in the server's stdout or stderr, or in audit JSON.

## Pilot metrics and golden set

```
pnpm build:api
pnpm pilot:metrics -- --from 2026-12-01 --to 2027-01-01
pnpm pilot:eval -- --labels /secure/golden/labels.json [--user admin@firm.example]
```

- **`pilot:metrics`** counts emails sent in the window (firm timezone): email outcomes, extracted
  lines, auto-confirmed and review-confirmed lines, pending, discarded, review reasons and three
  rates.
  - **Auto-accept:** lines confirmed without review over extracted lines. The pilot target is
    about 80%. It is a measurement, not a reason to loosen validation.
  - **Review:** the share of lines that needed a person.
  - **Observed error:** auto-confirmed lines that an Admin later edited. This is a lower bound,
    because it counts only errors someone corrected.
- **`pilot:eval`** reads a label file and compares it with what Timesight stored and answered.
  - **The label file holds real firm data:** keep it outside the repository.
  - **Entries:** reports per-field accuracy, missing lines, and auto-confirmed lines with a wrong
    field (the errors nobody saw).
  - **Questions:** run through the same validated Q&A path as the Ask tab. A question with a
    reviewed `plan` needs no AI; one without a plan uses the configured provider and is skipped
    if none is available. After a model change, run it again before trusting the auto-accept
    threshold (PRD B-11).

```json
{
  "entries": [
    {
      "gmailMessageId": "18c…",
      "sourceRef": "att:2/sheet:0/row:5",
      "client": "Mehta Traders",
      "category": "Audit",
      "minutes": 120,
      "workDate": "2026-10-01"
    }
  ],
  "questions": [{ "question": "Hours on Mehta Traders last quarter?", "expected": 12.5 }]
}
```

`expected` is in hours for hour questions and a count otherwise; grouped questions use
`expectedRows` (label → value). `sourceRef` and the Gmail message ID are shown in each entry's
trace on the Reports and Review screens.

## OpenAPI

The API serves its document at `/openapi` (UI) and `/openapi-json`. The release-gate test fails
if any route lacks a tag and summary, or if the number of documented operations differs from the
route decorators in the controllers.
