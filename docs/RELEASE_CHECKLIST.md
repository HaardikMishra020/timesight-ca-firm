# v1 release checklist (T20)

Status as of 8 December 2026. "Built" means code and automated tests exist and pass on PostgreSQL
with synthetic fixtures, recorded Gmail and recorded AI responses. Nothing here has been run
against live Google, a real AI provider, deployment storage or real firm timesheets.

## Gate commands

| Gate                                       | Command / evidence                                                 | Status                                                         |
| ------------------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| Frozen install, format, lint (incl. a11y)  | `pnpm install --frozen-lockfile`, `pnpm format:check`, `pnpm lint` | Pass locally                                                   |
| Secret scan of the public repository       | `pnpm secret-scan`                                                 | Pass locally (189 files)                                       |
| Backend tests on PostgreSQL                | `pnpm test:api` with `TEST_DATABASE_URL`                           | 252/252 in 34 suites locally                                   |
| Builds                                     | `pnpm build:api`, `pnpm build:web`                                 | Pass locally                                                   |
| OpenAPI completeness                       | `test/release-gate.int.spec.ts`                                    | Pass: 76 operations, all tagged and summarised                 |
| Secrets absent from responses, logs, audit | `test/release-gate.int.spec.ts` against the built server           | Pass                                                           |
| 12-month performance                       | `test/reports.int.spec.ts` (60,000 entries, report queries < 2 s)  | Pass locally; not measured on deployment hardware              |
| Backup and restore                         | `pnpm db:backup` / `pnpm db:restore` (see `OPERATIONS.md`)         | Drill passed on the demo database; CI step added               |
| Stuck-job and worker recovery              | Gmail sweep and email lease tests                                  | Pass                                                           |
| Pilot metrics and golden-set harness       | `pnpm pilot:metrics`, `pnpm pilot:eval`; `test/pilot.int.spec.ts`  | Built; needs the firm's ~200 labelled entries and 50 questions |
| GitHub Actions run                         | `.github/workflows/ci.yml`                                         | **Not run**: the changes are not pushed                        |

## P0 requirements and evidence

| Area            | Requirement                                                  | Status                                                                                                                           |
| --------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| F-1             | Google sign-in, allow-list, Owner/Admin roles                | Built (`google-signin.service.spec`, `identity-settings.int.spec`); live OAuth unverified                                        |
| F-2             | Read-only Gmail grant, encrypted token, disconnect revokes   | Built (`gmail-ingestion.int.spec`, `secrets.int.spec`); live OAuth unverified                                                    |
| F-3             | Admin manages employee addresses; only listed senders read   | Built in T19 (`employees.int.spec`, Settings › Employees); sender check uses `From` only                                         |
| F-4, F-5        | Financial year start, confidence threshold                   | Built (`identity-settings.int.spec`)                                                                                             |
| F-6             | Alert when Gmail authorisation fails                         | In-app banner on every Admin screen (T19); no email alert                                                                        |
| F-10–F-12, F-18 | 10-minute poll, dedup by message ID, raw store, email states | Built (recorded Gmail); worker not run live                                                                                      |
| F-13–F-15       | .xlsx/.xls/.csv, text bodies, body + attachment              | Built (`extraction.spec`, `email-processing.int.spec`); real samples pending                                                     |
| F-20–F-28       | Layout mapping + cache, text extraction, hours, dates, rules | Built; AI steps use the recorded provider only                                                                                   |
| F-30–F-33       | Client master, CSV import, alias/normalized/fuzzy match      | Built; **embedding similarity not built** (trigram only)                                                                         |
| F-34, F-35      | Categories: defaults, edit, merge, classification            | Built                                                                                                                            |
| F-40–F-46       | Review queue, actions, bulk, learning, audit                 | Built; HTTP-level guard tests partial                                                                                            |
| D-1             | Overview incl. pending count and ingestion health            | Built; AI weekly highlights are A-3 (P1), not built                                                                              |
| D-2–D-4         | Client, employee, category lists and detail views            | Built in T19 (Reports tab)                                                                                                       |
| D-5, D-6        | Drill-down to source email, cross-filters                    | Built                                                                                                                            |
| A-1             | Validated Q&A                                                | Built (T17); real provider and 50-question set pending                                                                           |
| A-2             | Summaries with entry references                              | Built (T18); real provider pending                                                                                               |
| B-1             | AI connections for OpenAI, Anthropic, Gemini                 | **Partial**: Groq and generic OpenAI-compatible adapter (`openai-compatible.spec`); OpenAI, Anthropic, Gemini adapters not built |
| B-2–B-6, B-8    | Routing, encrypted keys, test, capability gate, usage, pause | Built (T16) with the recorded provider                                                                                           |
| B-9             | Embedding model tracking and re-embedding                    | **Not built** (no embeddings yet)                                                                                                |
| B-10            | Provider/model/prompt stored per entry                       | Built; visible in each entry's trace                                                                                             |
| B-12            | AI settings Admin-only; data sent is described               | Built (T16)                                                                                                                      |
| NFR security    | Keys and content out of logs; encryption at rest             | Built; **KMS provider pending** hosting choice (environment keys today)                                                          |
| NFR backups     | Daily database and raw-store backup, RPO 24 h                | Scripts and runbook built; **scheduling** belongs to the deployment                                                              |
| NFR hosting     | India region, HTTPS                                          | **Not started**: no deployment yet                                                                                               |

## Unverified external integrations

These are written and tested only against recorded or local stand-ins. Do not call them complete
until each is tried for real:

1. Google sign-in with the firm's OAuth client (consent screen, allow-list, subject binding).
2. Gmail read-only grant, history sync, token revocation and reconnect on a real mailbox.
3. Sender authenticity beyond the `From` header (DKIM/SPF `Authentication-Results`).
4. AI vendor adapters: Groq is written against its documented API but untried with a real key; OpenAI, Anthropic and Gemini are not built.
5. A cloud KMS for envelope keys, and the deployment object store.
6. Real timesheet samples: spreadsheet layouts, text bodies and the golden set.
7. The GitHub Actions run of `ci.yml`, including the backup and restore drill on the runner's
   PostgreSQL client tools.
8. Scheduled backups, monitoring and alerts in the chosen hosting.
