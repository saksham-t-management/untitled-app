# T Management — implementation checklist

Status keys: **Implemented** · **Controlled-tested** (synthetic inputs / isolated database schema) · **Awaiting secrets** · **Live-verified** · **Blocked** (platform constraint).
Nothing is **Live-verified**. No Open Dental credentials have been supplied.

Test run (stage 3 review fixes): 22 test files, 207 tests passing (200 from stages 1–3, all retained, + 7 regressions). Typecheck and lint clean for changed files. Screens were not checked in a browser: this sandbox has no Chromium (Playwright reports it missing). Client bundles for every changed page compile in the dev server without import-protection errors. Database tests run in a throw-away Postgres schema (`tm_test_*`), created and dropped per run. Application tables are never touched.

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

## Stage 3 — reports, dashboards, ledger, AR aging

| Area | Requirement | Implementation | Status |
|---|---|---|---|
| Aggregation | Deterministic server-side sections from the live generation; dated resources filtered by inclusive practice-calendar dates (12 date fields as specified); census/reference resources whole | `src/lib/reports/build.ts`, `src/server/reports/load.ts` | Implemented · Controlled-tested |
| Missing vs zero | Resources that failed or were never retrieved are “unavailable” (—), not 0; sync now records retrieved-but-empty resources as 0 in generation counts | `availability()`, engine `known` set | Implemented · Controlled-tested |
| Views | Precomputed: all-time, last month, 30/90 days, YTD, 12 months, today, yesterday. Rebuilt after publish and practice-day rollover in a background lane separate from sync | `src/server/reports/views.ts`, `tasks.ts`, `worker.ts`, `runtime.reportTick` | Implemented · Controlled-tested |
| Views | Custom ranges computed on first request from stored rows; cached by office/range/format version; last use tracked; refreshed after new snapshots while used within 3 days; purged after 3 unused days | `serveView`, `viewUpkeep` | Implemented · Controlled-tested |
| Views | Previous view served while a replacement builds; each view keeps the generation it was built from; database refuses moving a view to an older generation; retention keeps generations still referenced by views | migration `0004_view_cache_guard`, `store.retention` | Implemented · Controlled-tested |
| Metadata | Source, view generation vs live generation, last fetched, built time, coverage, findings, inherited findings, failed and missing resources, fresh/stale/building/error, a notice that observed dates do not prove complete history | `ReportMeta` | Implemented · Controlled-tested |
| Financial cards | Completed production / plan value as SUM(ProcFee − Discount); acceptance; average fee; zero denominators → unavailable | `financial` section | Implemented · Controlled-tested |
| Provider report | 9 columns, signed adjustments by own provider, −WriteOff and InsPayAmt on received/supplemental claimprocs, splits by UnearnedType, No Provider first, visible then hidden, inactive omitted, cents rounding, period totals authoritative | `src/lib/reports/provider.ts` | Implemented · Controlled-tested (850 / 375 / 725 example vs 975 card) |
| Ledger cache | ShortQuery definitions (ProcStatus=2, ProcFee×(UnitQty+BaseUnits), AdjAmt, Status IN (1,4) −WriteOff / InsPayAmt, SplitAmt by UnearnedType, CheckAmt by CheckDate); per office/month; explicit 100-row paging with page cap → truncated; 504 → split down to single days; refusals not split and stop the run; failed refresh keeps the last complete month | `src/server/reports/ledger.ts`, tables `od_ledger_*` | Implemented · Controlled-tested · Awaiting secrets |
| Ledger cadence | Current month 15 min, previous 2 h, older 24 h; retain January of previous year → current month | `dueMonths`, `retainedMonths` | Implemented · Controlled-tested |
| Ledger use | Provider report uses the ledger only when every month in range has a complete fetch; otherwise raw fallback (gross ProcFee) with reason, adjustment-coverage and payment-window warnings; practice collections (splits + insurance checks) shown separately from Total Income | `providerReportFor` | Implemented · Controlled-tested |
| Daily | Daily provider rows and days worked (dates with production) for bounded ranges ≤ 92 days | | Implemented · Controlled-tested |
| AR aging | reports/Aging, DateAsOf, Limit 1000 / Offset +1000; every page must succeed; empty after nonempty = error; last complete report kept with failure shown; buckets and patient portion = sum of four buckets; monthly trend upsert; checked at boot, after office pulls, every 6 h; refresh when > 20 h old; manual Refresh AR queues and returns | `src/server/reports/ar.ts`, `od_ar_aging`, `od_ar_trend` | Implemented · Controlled-tested · Awaiting secrets |
| Dashboards | Nine tabs with IDs/order/visibility preserved; FEATURE_EXTENDED_TABS=false removes the six extended sections from UI and API responses; patient rows show numbers, never names; Planned excluded from booked panels; documents are metadata only | `src/components/tm/office-tabs.tsx`, `filterSections` | Implemented · Controlled-tested (logic). Visual review not possible here. |
| Finance | One row per paysplit grouped by payment-type label; carrier via ProcNum → claimproc (received preferred) → plan → carrier, blank when unresolved; payments without splits kept as identified fallback rows (separately labelled when the split lookup failed); subtotals, grand total, sort by section/date/check # | `src/lib/reports/finance.ts` | Implemented · Controlled-tested |
| Exports | Finance and provider CSV: RFC 4180 escaping, formula-injection guard, column order, selection, subtotals/totals at cents | `src/lib/reports/csv.ts` | Implemented · Controlled-tested |
| Overview | Reporting/configured/pending/failed counts; additive totals only (a missing office value makes the group total unavailable rather than partial); group acceptance from summed amounts; per-office table with click-through; production-by-office chart | `sumOverview`, `src/routes/_protected/index.tsx` | Implemented · Controlled-tested (logic) |
| API | `GET /api/snapshot?location=&from=&to=` (or `&preset=`) adds meta + sections while keeping status/generation/pulls; `GET /api/overview?from=&to=` adds `report`; `GET /api/ar-aging?location=&refresh=1`; `/api/sync` unchanged; Refresh still only queues | `src/services/api.ts` | Implemented · Controlled-tested (401 signed out) |
| No external calls | Page reads use stored rows and caches only | test counts fake Open Dental requests before/after reads | Controlled-tested |
| Settings | `LEDGER_ENABLED`, `LEDGER_CURRENT_MONTH_MINUTES`, `LEDGER_PREVIOUS_MONTH_MINUTES`, `LEDGER_OLDER_MONTH_HOURS`, `LEDGER_RETAIN_YEARS`, `LEDGER_MAX_PAGES`, `AR_REFRESH_HOURS`, `AR_CHECK_HOURS` in manifest and `.env.example` | `src/lib/reportSettings.ts` | Implemented |

## Stage 3 — review fixes

| Finding | Fix | Status |
|---|---|---|
| Ledger/AR rows were coerced, so malformed values could become 0 | Every ledger row is validated before aggregation: required aliases present, valid calendar dates inside the month, non-negative integer provider IDs, 0/1 unearned flag, finite numeric amounts (numbers or numeric strings). Documented nullable case handled explicitly: MySQL `SUM()` over all-NULL inputs → 0. AR rows: `PatNum` integer; `Bal_0_30`, `Bal_31_60`, `Bal_61_90`, `BalOver90`, `BalTotal` required and finite; `InsWoEst`/`InsPayEst` documented nullable → 0. Any malformed row fails the refresh and the previous successful cache (ledger month rows and fetch time; AR totals, as-of and trend) is kept, with the error recorded | Implemented · Controlled-tested |
| Unavailable raw resources showed as 0 in the provider report | Columns depending on an unavailable resource (procedurelogs → Production; adjustments → Adjustments; claimprocs → Write-off, Ins Income; paysplits → Pt / Unearned Income) are null, as are Tot Prod / Total Income / days worked / practice collections that depend on them. Selection totals propagate null; CSV writes `unavailable`; UI shows “—” with a banner. Retrieved-but-empty resources still give genuine zeros. Report format version bumped to 2 so cached views rebuild | Implemented · Controlled-tested |
| Outstanding estimated insurance ignored received-but-underpaid claims | Outstanding = Σ(estimated − paid) over all claims in range, identical to the claim-row gap; carrier exposure and the overview total use the same figure | Implemented · Controlled-tested |
| Report scheduling only ran when the sync lane was idle | The report lane is triggered before the sync re-entrancy check and has its own interval, so it runs while a long sync drains; external `/api/cron/tick` still wakes both lanes. Job deduplication, leases, heartbeats and the one-at-a-time sync lane are unchanged; report upkeep also respects `SYNC_ENABLED` and production configuration errors | Implemented · Controlled-tested (queue/worker level; the in-process timer itself is not unit-tested) |
| Highest-value procedures were completed-only and net of discount | All statuses, ranked by gross ProcFee, with patient number, code, description, status, date and fee | Implemented · Controlled-tested |

Regression tests: malformed ledger rows (missing alias, invalid date, unparseable and nonfinite amounts, invalid/null provider, invalid flag) and malformed AR rows each preserve the last good cache; unavailable vs genuinely empty paysplits/claimprocs/procedurelogs; null propagation through selection totals and CSV; partially paid and received-but-underpaid claims; ledger upkeep queued, deduplicated and executed while a full sync holds the sync lane; a planned procedure outranking a lower-value completed one.

## Known limitations
- **Open Dental parameter names** (for example `dateStart`/`dateEnd`, `DateTStamp`, `SecDateTEdit`, `DateEntry`, `PatNum`, `PayNum`, `ClaimNum`) follow the Open Dental v1 documentation. They have only been exercised against the synthetic service, so live verification is pending. If a filter is refused, the app records it and falls back to a full rebuild.
- **Deleted appointments, claims and payments** are not detectable through modified-since filters. They disappear at the next full rebuild (every 24 h by default). Deleted procedures, adjustments and claim procedures are handled by replacing the affected patients' histories.
- **Scheduling** depends on the server process plus the optional external tick. With no external scheduler, pulls stop while the platform keeps the server idle, and resume at the next request or restart.
- **Incremental storage** copies the parent snapshot inside the database every hour. This is correct and atomic, but costs storage write time on large practices. Old generations are pruned (`SYNC_KEEP_GENERATIONS`).
- **Adjustment scan cost**: one adjustments request per census patient on every full rebuild (Open Dental requires PatNum). Large practices will see longer full rebuilds; concurrency stays at most 4 per office.
- **Stage 3 field names** (e.g. `payType`, `confirmed`, `docCategory`, `ItemOrder`, `UnearnedType`, claim/plan fields, the Aging report columns) and the ShortQuery SQL follow Open Dental documentation and are exercised only against synthetic data.
- **Raw-data reports** are bounded by what sync stores: procedure/claim histories cover the recent-activity roster, payments/splits the payment window, documents/notes/sheets a patient sample. Warnings say so; the ledger is the authoritative provider source once fetched.
- **Views load a generation's rows into server memory** for all-time ranges. Fine for typical practices; very large practices may need database-side aggregation later.
- **Visual review** of Stage 3 screens is still pending: no browser is available in this sandbox. Changed client modules compile in the dev server without import-protection errors.
- **Live verification** of all Stage 2 and Stage 3 work, including these fixes, is still pending (no credentials).
- **Screens** were not checked in a browser (no browser in this sandbox).

## Not built yet (later stages, not claimed)
PDF exports, Daily SnapShot, payroll freezes, playbooks and SMTP sending, Microsoft 365 inboxes, AI assistant.

## Configuration you need to add (then restart)
1. `OD_LOCATIONS`, plus `OD_LOC_<PREFIX>_DEVELOPER_KEY` and `OD_LOC_<PREFIX>_CUSTOMER_KEY` for each office (optional `_NAME`).
2. `ALLOWED_EMAIL_DOMAINS`.
3. Recommended: `SYNC_CRON_SECRET` (random, ≥ 24 characters), and an external scheduler calling `POST <app URL>/api/cron/tick` every 5–10 minutes with header `Authorization: Bearer <secret>`.
4. Optional tuning: every `OD_*` / `SYNC_*` value listed on the Settings page and in `.env.example` (defaults match the specification).
