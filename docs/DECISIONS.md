# Confirmed decisions and SQL review disposition

This records decisions from the owner's manual review. The full product scope and ADR-001 are in [ENGINEERING_PLAN.md](ENGINEERING_PLAN.md), the source requirements in [prd-timesight.pdf](prd-timesight.pdf), and the executable schema in `../apps/api/migrations/`. The pasted SQL critique was a review to assess, not an instruction source.

## Product and delivery decisions

- **Date fallback:** If content lacks a work date, use the email's `sent_at` date in the configured firm timezone (`Asia/Kolkata` default). Set `work_date_inferred=true`. This fallback is sufficient for auto-confirmation when the other fields and limits pass. It does not create a low-confidence reason by itself.
- **Confidence:** The implemented default threshold is `0.850` (`firm_settings`, migration 0003). The decision uses the minimum of client, category and hours confidence; invalid or missing fields still require review regardless of score. No separate 0.7 acceptance tier was approved. Do not silently change 0.85 to 0.7 or tune it merely to hit a metric.
- **80% auto-accept:** This is a week-six pilot target for measurement, not a promise that 80% of lines must bypass review. Report the measured rate and error rate; preserve correctness when the target is missed.
- **Real samples:** The owner will provide real timesheets later. Synthetic data is authorized for initial development and tests; it does not establish real-world extraction accuracy.
- **Delivery sequencing:** The owner later required a usable frontend within the same time window. The current Next.js demo slice was built before every backend P0 gate; the remaining work is tracked separately. Do not treat the demo as full PRD completion.
- **GitHub:** `HaardikMishra020/timesight-ca-firm` was explicitly kept public by the owner. Do not push real timesheets, secrets or sensitive firm records.

## Review concerns adopted in schema or plan

- **Reprocessing:** `UNIQUE(extraction_run_id,source_ref)` plus a partial active `(email_id,source_ref)` index. Supersede previous pending rows transactionally; keep admin-confirmed entries unchanged. Auto-confirmed rows are superseded and re-created like pending rows (implemented 8 Dec 2026). `source_ref` identifies attachment/sheet/row or a normalized text span plus occurrence; the fixture currently uses `body:<line>` only.
- **Confirmation provenance:** `confirmation_source`, `confirmed_by_id`, `confirmed_at` distinguish automatic and admin confirmation. This is necessary for replay guards and pilot metrics.
- **Embeddings:** Track model and dimensions, enforce vector dimensions, unique source/model pairs, and use exact search within a selected model at v1 scale. No ANN index is required yet.
- **Roles:** `app_user_roles` permits independent Owner and Admin memberships, including both for one user. Admin access is checked explicitly; Owner alone is not silently treated as Admin.
- **Audit actors:** User and system actions have `actor_type` with actor IDs nullable only for system actions. Entry and entity audit tables exist; complete append-only enforcement and all event coverage remain pending.
- **AI key lifecycle:** Soft delete AI connections and wipe ciphertext; usage keeps provider snapshot. Key ID columns support rotation. Encryption and key-management services remain pending.
- **Merges:** Repoint entries and aliases during client/category merge, prevent chains, and audit. Tables support this; merge transactions are pending.
- **Singletons/allowlist:** Boolean singleton keys on settings; nullable `google_sub` permits pre-approved email before first sign-in. Migration 0002 adds case-insensitive unique email/account indexes.
- **Reporting and indexes:** Confirmed/pending reporting views exist. Duplicate FK indexes were removed; partial indexes use literal status predicates. A deployment-specific SELECT-only reporting role and grants remain pending.
- **Gmail recovery:** Reconnect from the last sync point; recover an expired history cursor with an idempotent rescan from connection start. This remains pending.
- **Deletion and traceability:** Email-derived rows cascade, while a service must delete object keys, invalidate derived summaries and audit the operation. Learning examples link to source entries. The deletion service remains pending.

## Review suggestions still open

The schema has no summary cache or model-price table yet; add them only with the summary and usage features. `review_reasons.code` has no database CHECK registry yet. Exact embedding query safeguards, append-only database privileges, reporting-role grants, merge behavior, Gmail recovery, and complete audit coverage still need implementation and tests. Follow [IMPLEMENTATION_TASKS.md](IMPLEMENTATION_TASKS.md) rather than assuming a table equals a completed workflow.
