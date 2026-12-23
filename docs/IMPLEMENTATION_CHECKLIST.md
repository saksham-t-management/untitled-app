# T Management — implementation checklist

Statuses: **Implemented** · **Tested** (with controlled inputs) · **Awaiting secrets** · **Live-verified** · **Blocked/Replaced** (platform constraint, decided by the owner).
Nothing has been live-verified against Open Dental: no keys have been supplied yet.

## Stage 1 — foundation

| Area | Requirement | Implementation | Status |
|---|---|---|---|
| Offices | OD_LOCATIONS → slug/prefix, per-office keys, name override | `src/lib/offices.ts` `parseOffices` | Implemented · Tested |
| Offices | No keys = pending; one key = error; duplicate slugs rejected | same | Implemented · Tested |
| Offices | Legacy OD_DEVELOPER_KEY/OD_CUSTOMER_KEY → `default` | same | Implemented · Tested |
| Offices | Office-scoped patient/provider IDs | `patientId`/`providerId`; `od_records.office` + generation scoping | Implemented · Tested |
| Offices | 13-office reporting reference mapping (not auto-enabled) | `REPORTING_OFFICES` | Implemented |
| Dental storage | 30 resources, full JSON, key/date/ref/patient indexes | `src/lib/resources.ts`, `od_records` | Implemented · Tested (DB) |
| Dental storage | Dedupe within generation | `prepareRows` + unique index `(generation, resource, key)` | Implemented · Tested (DB) |
| Dental storage | subscriptions without reliable key | deterministic content hash (`key_is_hash`) | Implemented · Tested |
| Dental storage | Generations + one live pointer per office; atomic publish | `od_generations`, `od_live`, `publishGeneration` (single transaction) | Implemented · Tested (DB) |
| Dental storage | Failed rebuild leaves previous live snapshot | `failGeneration` | Implemented · Tested (DB) |
| Dental storage | Pull metadata, counts, coverage, failures, completeness | `od_pulls`, generation columns | Implemented (filled by stage 2 sync) |
| Dental storage | Cached views by office/range/format version | `od_view_cache` | Implemented (used from reporting stage) |
| Storage | Settings, jobs (dedupe), report artifacts (freeze flag), audit | `app_settings`, `jobs`, `report_artifacts`, `audit_log` | Implemented |
| Storage | Email/chat storage separate from dental | reserved for a separate schema module | Later stage |
| Storage | SQLite / DATA_DIR | Managed Postgres (owner-approved); survives restarts and deployments | Replaced |
| Auth | Operator accounts, self-registration, 4-digit code, 7-day bearer sessions, AUTH_SECRET, hash utility, IP rate limit | Platform sign-in (owner-approved); `/api/auth/*` returns 404 with an explanation and is audited | Replaced |
| Auth | ALLOWED_EMAIL_DOMAINS restriction | `resolveViewer` → 403 | Implemented · Tested (logic) |
| Auth | Production requires sign-in; placeholder / public-demo keys rejected | `validateConfig`; production with errors → 503 on data APIs/health | Implemented · Tested |
| Auth | Dev open access explicitly identified | banner + viewer name “Open access (development)” | Implemented |
| Auth | Audit with timestamp, event, user, trusted IP, sanitized | `audit()` → `audit_log` | Implemented · Tested (sanitize/IP) |
| Auth | Sign out, expired-session redirect | header Sign out; 401 → `/sign-in` | Implemented |
| API | GET /api/me, /api/locations; GET /healthz (public, office detail only when authorized); 401/403/404/405 | `src/routes/*.ts`, `src/services/api.ts` | Implemented · Tested (curl: 200/401/404/405) |
| Shell | Brand, 1180px layout, light/dark tokens by OS, wordmark placeholder | `components/tm/shell.tsx`, `.tm` in `styles.css` | Implemented (browser check unavailable in sandbox) |
| Shell | Header: Home, office, date range, source, pulled, Refresh, Payroll, Email, Settings, Sign out | same; Refresh/Payroll/Email disabled until their stages | Implemented (partial by design) |
| Dates | 7 presets, practice TZ, open-upper rolling ranges, inclusive custom | `src/lib/dates.ts` | Implemented · Tested |
| Home | Group overview for several offices; one office opens it directly | `routes/_protected/index.tsx` | Implemented |
| Tabs | 9 distinct tabs; 6 hidden unless FEATURE_EXTENDED_TABS | `src/lib/tabs.ts` | Implemented · Tested |
| Settings | Live config status + manifest (set/unset only, never values) | `routes/_protected/settings.tsx` | Implemented |

Font note: the platform's required font (Google Sans Flex) is kept instead of the system sans-serif.

## Not built yet (later stages, not claimed)
Open Dental sync and full rebuild, reports, charts, CSV/PDF, Daily SnapShot, Payroll, playbooks and SMTP sending, Microsoft 365 inboxes, AI assistant, schedulers.

## Configuration manifest
See `src/lib/manifest.ts` (also shown on the Settings page). What you need to supply:
1. `OD_LOCATIONS` (for example `Alpharetta,Start Smiling`), plus `OD_LOC_<PREFIX>_DEVELOPER_KEY` and `OD_LOC_<PREFIX>_CUSTOMER_KEY` for each office (optionally `_NAME`).
2. `ALLOWED_EMAIL_DOMAINS` (your work domains).
3. Optional: `FEATURE_EXTENDED_TABS`, `PLAYBOOK_TZ`, `PUBLIC_URL`, `LOG_LEVEL`.
4. Reserved for later stages: `SMTP_*`.

Restart the app after changing any of these.
