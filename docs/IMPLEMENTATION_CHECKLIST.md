# T Management — implementation checklist

Status keys: **Implemented** · **Controlled-tested** (synthetic inputs / isolated database schema) · **Awaiting secrets** · **Live-verified** · **Blocked** (platform constraint).
Nothing is **Live-verified**. No Open Dental credentials have been supplied.

Test run (stage 2 review fixes): 20 test files, 167 tests passing (158 existing + 9 regressions). Database tests run in a throw-away Postgres schema (`tm_test_*`), created and dropped per run. Application tables are never touched.

## Stage 1 — foundation

| Area | Requirement | Implementation | Status |
|---|---|---|---|
| Offices | OD_LOCATIONS → slug/prefix, per-office keys, name override; pending / one-key error / duplicate rejection; legacy `default` | `src/lib/offices.ts` | Implemented · Controlled-tested |
| Offices | Office-scoped patient/provider identity | composite (generation, office) keys; `patientId`/`providerId` | Implemented · Controlled-tested |
| Dental storage | 30 resources, full JSON, key/date/ref/patient indexes, dedupe, keyless subscriptions hashed | `src/lib/resources.ts`, `od_records` | Implemented · Controlled-tested |
| Dental storage | Generations, one live pointer per office, pulls, cached views, settings, jobs, artifacts, audit | `src/server/db/schema.ts` | Implemented |
| Auth | Platform sign-in (owner decision) replaces AUTH_USERS / AUTH_SECRET / emailed codes; `/api/auth/*` returns explanatory 404 | `src/services/api.ts` | Blocked by platform (replaced, owner-approved) |
| Auth | ALLOWED_EMAIL_DOMAINS, audit log with sanitized fields and client IP | `src/server/core.ts` | Implemented · Controlled-tested |
| Shell | Brand, theme tokens, header, 7 date presets in practice timezone, 9 tabs (6 behind FEATURE_EXTENDED_TABS) | `src/components/tm/shell.tsx`, `src/lib/dates.ts`, `src/lib/tabs.ts` | Implemented · Controlled-tested (logic). Browser check not possible here. |

## Stage 2 — foundation fixes

| Fix | Implementation | Status |
|---|---|---|
| Placeholder variants (`__REPLACE_WITH_*__`, `<…>`, `${…}`, `{{…}}`, `your-…`, `changeme`, …) rejected | `isPlaceholder` in `src/lib/config.ts` | Implemented · Controlled-tested |
| Same viewer, domain and config checks on every backend entry point (including getConfigStatus) | `requireViewer` / `resolveViewer`; static test checks every server function and API handler | Implemented · Controlled-tested |
| Production open access refused from the platform's actual sign-in state | `resolveViewer` → 503 when the platform reports sign-in off and NODE_ENV=production | Implemented |
| Records, pulls, cached views and live pointers must match their generation's office | composite foreign keys on (generation_id, office) | Implemented · Controlled-tested |
| Raw writes only to a building generation; cached views only for a published one | database triggers `od_building_guard`, `od_view_cache_guard` | Implemented · Controlled-tested |
| Conditional, concurrency-safe publish/fail; an older generation never replaces a newer one; an incremental built on a stale parent is refused | database functions `od_publish` (row lock + per-office advisory lock), `od_fail` | Implemented · Controlled-tested (including 3 concurrent publishes) |
| Indexed dates normalized to YYYY-MM-DD; raw JSON keeps the original timestamp | `toDate` | Implemented · Controlled-tested |
| "Connected" replaced: Keys configured → Verified only after a successful request or pull | `od_sync_state.verified_at`, `SyncPills` | Implemented · Controlled-tested |

## Stage 2 — Open Dental integration and sync

| Area | Requirement | Implementation | Status |
|---|---|---|---|
| Client | Base URL, `ODFHIR dev/customer` header, explicit office, credentials never serialized | `src/server/od/client.ts` | Implemented · Controlled-tested · Awaiting secrets |
| Client | Read-only: GET plus validated ShortQuery (single SELECT, no comments, separators or write words outside literals); not exposed to browsers | `src/server/od/readonly.ts` | Implemented · Controlled-tested |
| Client | Max 4 concurrent per office with independent queues; timeouts; retries on 5xx/429/network; cancellation | per-office semaphores, AbortSignal | Implemented · Controlled-tested |
| Client | Limit ≤100 / Offset until a short page; caps flagged as truncated; failed page throws (never a partial success); refused/malformed classified | `pages()` | Implemented · Controlled-tested |
| Full sync | Census → finance roster (appointments, recent payments, edited claims) → roster procedure/claim-procedure histories → census-wide adjustment scan → paysplits by PayNum → 19 reference resources → document/note/sheet sample → backfill → checks | `runFullSync` in `src/server/sync/engine.ts` | Implemented · Controlled-tested · Awaiting secrets |
| Full sync | Rows written page by page (no whole-practice memory load); pull rows, counts, coverage, failures, findings stored | `od_pulls`, generation metadata | Implemented · Controlled-tested |
| Full sync | Publish only after acceptance; failure or rejection leaves the previous live snapshot | `od_publish` / `od_fail` | Implemented · Controlled-tested |
| Full sync | An empty upstream table (pull `ok`, 0 rows) is distinct from a failed retrieval (pull `failed` plus `resource_failed` finding) | | Implemented · Controlled-tested |
| Incremental | Hourly; overlap of 60 min before the previous pull's start; DateTStamp / SecDateTEdit / DateEntry filters | `runIncrementalSync` | Implemented · Controlled-tested · Awaiting secrets |
| Incremental | Database-side copy of the parent, replacement of affected patients' procedure, adjustment and claim-procedure histories (handles deletions), upsert of changes, paysplits; atomic publication | `copyFrom`, `replacePatient` (one transaction per patient), `od_publish` | Implemented · Controlled-tested |
| Incremental | Unsupported filter or truncated change sweep → failed, then automatic full rebuild | `needsFull` handling in runner | Implemented · Controlled-tested |
| Completeness | Retry after delay (default 120 s), single-row fallback, dropped classification, repair up to 500, completed appointments without procedures, claims without detail, failed patient lookups, truncated sweeps, inactive-adjustment coverage | engine `patientHistories`, `repairAndCheck` | Implemented · Controlled-tested |
| Completeness | Reject when dropped > SYNC_DROP_MIN **and** > SYNC_DROP_PCT; findings kept even on accepted snapshots | `enforceDropPolicy` | Implemented · Controlled-tested |
| Worker | Durable jobs: atomic claim, leases with heartbeat, attempts, dedupe per office, abandoned-job recovery, one pull at a time across all workers | `src/server/sync/queue.ts` | Implemented · Controlled-tested |
| Scheduler | In-process scheduler (20 s boot delay, then a 60 s tick); missed schedules catch up once; after a failure, waits one interval before retrying | `src/server/sync/runtime.ts`, `runner.ts` | Implemented · Running in the dev server (tick recorded in `app_settings`) |
| Scheduler | External wake-up: `POST /api/cron/tick` with `Authorization: Bearer $SYNC_CRON_SECRET` (timing-safe compare) | `handleCronTick` | Implemented · Awaiting secret and external scheduler setup |
| API | `GET /api/sync`, `GET /api/snapshot?location=` (503 with reason when there is no snapshot; 404 for unknown office), `GET /api/overview`; `&refresh=1` queues work and returns the stored state immediately | `src/services/api.ts` | Implemented · Controlled-tested (curl: 401 when signed out, 405 for wrong methods) |
| API | Database failure → 500 "Database unavailable", never an empty healthy result | `dbFailure`, `locationsPayload.dbError` | Implemented · Controlled-tested (store level) |
| UI | Refresh wired to the queue (office goes to the front; overview queues all configured offices); states shown: pending, keys configured, verified, queued, running, up to date, stale, incomplete, failed; status polling (3 s while active, 30 s otherwise); reload when a new snapshot is published; findings and per-resource pull table | shell, overview, office page | Implemented. Browser check not possible here (sandbox has no browser). |
| UI | Page loads never start an external pull (only Refresh, the schedule or the cron tick do) | | Implemented |
| Settings | Manifest extended with every new setting; `.env.example` updated | `src/lib/manifest.ts`, Settings page | Implemented |

## Stage 2 — review fixes

| Finding | Fix | Status |
|---|---|---|
| Adjustments were fetched only for the recent-activity roster | Full rebuild scans adjustments for every census patient (inactive included by default), separate from the roster's procedure/claim-procedure histories. The `adjustments` pull row is `ok` only when every census patient was scanned; skipped inactive patients, dropped lookups or a truncated census record it as `partial` with a gap finding | Implemented · Controlled-tested |
| Incremental snapshots silently dropped the parent's unresolved gaps | Each incremental reads the parent's findings and failures. Dropped patient histories, dropped adjustment scans and missing paysplits are retried from their stored full target lists even with no new activity; failed reference resources are re-pulled; failed patient lookups are re-attempted. A finding is cleared only when its retry succeeds; otherwise it is kept with `inheritedFrom` (the generation that first raised it). Snapshot-wide checks are re-assessed each time; coverage and sampling notices (truncated sweeps, inactive-adjustment exclusion, document sample) carry forward until a full rebuild | Implemented · Controlled-tested |
| Response-body read errors became empty results | Timeout and cancellation stay armed through body reading and parsing. An interrupted body → `network`, a stalled body → `timeout`, an empty 200 body → `empty_body`; all are retried, then fail the pull (previous live snapshot kept). A genuine `[]` (and HTTP 204) remains a valid empty result | Implemented · Controlled-tested |

Regression tests (`src/server/sync/__tests__/sync.test.ts`, `src/server/od/__tests__/client.test.ts`): inactive census patient with an adjustment and no activity; active patient outside the roster with an adjustment; inactive-exclusion marked partial and carried forward; failed reference resource still incomplete after an unrelated incremental, then cleared after repair; dropped patients retried with no changes (kept while failing, cleared on success); interrupted, stalled and cancelled bodies; empty body vs genuine empty array; interrupted census body keeps the previous live snapshot.

## Known limitations
- **Open Dental parameter names** (for example `dateStart`/`dateEnd`, `DateTStamp`, `SecDateTEdit`, `DateEntry`, `PatNum`, `PayNum`, `ClaimNum`) follow the Open Dental v1 documentation. They have only been exercised against the synthetic service, so live verification is pending. If a filter is refused, the app records it and falls back to a full rebuild.
- **Deleted appointments, claims and payments** are not detectable through modified-since filters. They disappear at the next full rebuild (every 24 h by default). Deleted procedures, adjustments and claim procedures are handled by replacing the affected patients' histories.
- **Scheduling** depends on the server process plus the optional external tick. With no external scheduler, pulls stop while the platform keeps the server idle, and resume at the next request or restart.
- **Incremental storage** copies the parent snapshot inside the database every hour. This is correct and atomic, but costs storage write time on large practices. Old generations are pruned (`SYNC_KEEP_GENERATIONS`).
- **Adjustment scan cost**: one adjustments request per census patient on every full rebuild (Open Dental requires PatNum). Large practices will see longer full rebuilds; concurrency stays at most 4 per office.
- **Live verification** of all Stage 2 work, including these fixes, is still pending (no credentials).
- **Screens** were not checked in a browser (no browser in this sandbox).

## Not built yet (later stages, not claimed)
Financial and other report calculations, charts, CSV/PDF, Daily SnapShot, payroll, playbooks and SMTP sending, Microsoft 365 inboxes, AI assistant.

## Configuration you need to add (then restart)
1. `OD_LOCATIONS`, plus `OD_LOC_<PREFIX>_DEVELOPER_KEY` and `OD_LOC_<PREFIX>_CUSTOMER_KEY` for each office (optional `_NAME`).
2. `ALLOWED_EMAIL_DOMAINS`.
3. Recommended: `SYNC_CRON_SECRET` (random, ≥ 24 characters), and an external scheduler calling `POST <app URL>/api/cron/tick` every 5–10 minutes with header `Authorization: Bearer <secret>`.
4. Optional tuning: every `OD_*` / `SYNC_*` value listed on the Settings page and in `.env.example` (defaults match the specification).
