# T Management — implementation checklist

Status keys: **Implemented** · **Controlled-tested** (synthetic inputs / isolated database schema) · **Browser-tested** (screen checked in a real browser) · **Live-tested** (against a real Open Dental office) · **Awaiting secrets** · **Blocked** (platform constraint).
Nothing is **Live-tested**: no Open Dental credentials have been supplied. Nothing is **Browser-tested**: this sandbox has no Chromium (Playwright reports it missing).

## Update 5 — integration and verification

**Baseline before changes:** 39 files, 384 tests. With the default 5 s timeout, 10 database tests timed out (QR62314, ops/cutoff, stage4Fixes, mail partial-import); they still timed out with files run one at a time. The previously reported 331 was out of date. With `--testTimeout=300000 --hookTimeout=300000` the baseline gave **384 passed, 0 failed, 0 skipped**.

**Final run:** `bunx vitest run --testTimeout=300000 --hookTimeout=300000` → 40 files, **390 passed, 0 failed, 0 skipped**. No assertions were removed and no tests were skipped. `tsc --noEmit` shows only the 2 known `ve.vite.config.ts` errors. Biome is clean for every changed file. `bun run rbac:check` reports that the app has no prebaked roles, so there was nothing to check (access is controlled by EMAIL_ADMINS/ACCOUNT_ADMINS and the Update 4 approval states). `bun run build` was not run because nobody asked for it.

New behavior and where it lives:
- Assistant instructions now say it sees only the current user's connected personal mailboxes (`src/server/assistant/policy.ts`, POLICY_VERSION 2). This is enforced in SQL through `visibleMailboxSql` (`src/server/assistant/chat.ts`, `src/server/ms/service.ts`).
- `MS_TENANT_ID` is labelled OBSOLETE for the removed organization feature (`src/lib/manifest.ts`, `src/lib/msSettings.ts`). `DIRECTORY_REFRESH_HOURS` was already obsolete.
- The stale text saying `MS_CLIENT_SECRET` "keys refresh-token encryption" was corrected. Since Update 2 the client secret and `MS_TOKEN_ENCRYPTION_KEY` are independent.
- The leftover "organization-wide / shared mailbox" sentence was removed from the Microsoft settings panel (`src/components/tm/microsoft.tsx`). Retirement responses for removed endpoints and callbacks stay on purpose, because they deny old requests safely (410, no work, no token request).
- Settings → Accounts is shown only to `isAccountAdmin` and Email access log only to `isEmailAdmin`. Neither role grants reading anyone else's mail.
- `docs/microsoft-app-registrations.md` is the manual Entra checklist, **all items PENDING**.
- Regression tests are in `src/lib/__tests__/update5.test.ts` (6 tests): config documentation and secret flags, obsolete-setting warnings, assistant scope, no organization wording on screens, permission gating in Settings, and that the Entra checklist is documented and still pending.

Areas covered by retained tests (all passing): personal-only Graph requests, organization retirement and obsolete callback/job handling (`retire.test.ts`, `guardsMs.test.ts`), customer-tenant approval links and the separate secret/key lifecycle (`update2.test.ts`), access-log events, filters, export and coalescing, pending/disabled users across APIs, downloads and chat tools, trusted proxy metadata, and reporting/scheduled delivery with a capture mail service.

Browser checks: **none performed**. Playwright reports that Chromium is not installed. Visual checks are still pending on desktop and mobile in light and dark themes for: Overview, office reports, Payroll, Settings, personal connection states, approval-link pages, Email reader/assistant, Email access log and Accounts.

Live checks pending: real Open Dental offices, real Microsoft sign-in and Graph sync, real SMTP delivery, and the real model.

Platform-managed authentication: AIS sign-in and session handling are owned by the platform and were not verified here. Whether the platform provides a managed key for token storage is also unverified, so `MS_TOKEN_ENCRYPTION_KEY` is still required.

Manual Entra tasks pending: every item in `docs/microsoft-app-registrations.md`.

Remaining functional differences: none known beyond those recorded in earlier updates. The organization-wide mailbox feature has been removed on purpose.

Client-data migration, connections to the old server, credential rotation, Entra changes, production cutover and deletion of the old software were **not** performed.

Test run (Update 4): 39 test files, **384 tests passed, 0 failed, 0 skipped** (`bunx vitest run --testTimeout=120000`). `tsc --noEmit`: only the 2 known `ve.vite.config.ts` errors. Migration `0012` (application access tables) applied to the development database; nothing reset. `bun run build` not run (not requested).

Previous run (Update 3): 38 test files, **370 tests passed, 0 failed, 0 skipped** (`bunx vitest run --testTimeout=120000`). (Correction: the Update 2 run below was 37 files, not 38; its test count was correct.) `tsc --noEmit`: only the 2 known `ve.vite.config.ts` errors. Migrations `0010` (access log table) and `0011` (search last-seen column) applied to the development database; nothing reset. `bun run build` not run (not requested).

Previous run (Update 2): 38 test files, **356 tests passed, 0 failed, 0 skipped** (`bunx vitest run --testTimeout=90000`). `tsc --noEmit`: only the 2 known `ve.vite.config.ts` errors. Migration `0009` applied to the development database (adds `ms_invitations.revoked_at`; nothing reset). `bun run build` not run (not requested).

Previous run (Update 1): 37 test files, **342 tests passed, 0 failed, 0 skipped** (`bunx vitest run --testTimeout=90000`; database tests need the longer timeout because each statement round-trips to managed Postgres — with the 5 s default, 12 database tests in `ms.test.ts`/`mail.test.ts` already timed out before this update). `tsc --noEmit`: only the 2 known errors in the platform's `ve.vite.config.ts`. `bun run build` was not run (not requested).

Previous run (stage 5E, final): 35 test files, **331 tests passed, 0 failed, 0 skipped** (`bunx vitest run --testTimeout=300000 --hookTimeout=300000`; database tests need the longer timeout here because each statement round-trips to managed Postgres). Production build (`bun run build`) succeeds. `tsc --noEmit`: only 2 errors, both in the platform's visual-editor config `ve.vite.config.ts` (not app code). `bun run check` (Biome): 11 formatting errors, all in platform-scaffolded files (`src/components/rbac/Can.tsx`, `src/hooks/useCan.ts`, `useRbac.ts`, `useRbac.test.tsx`, `useRoles.ts`, `src/server/db/guard-rbac-schema.ts`, `seed-roles.ts`, `seed-roles.test.ts`, `src/server/rbac/check.ts`, `check.test.ts`, `vite.config.ts`). Evidence they are platform-owned: the same 11 errors appear with every app change stashed, and these files are kept identical to `/base` by scaffold-sync tests, so reformatting them would break those tests. Every app-authored file is Biome clean.

Previous run (stage 5D): 33 files, 324 tests.
Previous run (stage 5C): 32 files, 310 tests.
Previous run (stage 5B): 31 files, 293 tests.
Previous run (stage 5A): 29 files, 279 tests.
Previous run (stage 4 review fixes): 27 test files, 261 tests passing (256 from stages 1–4, all retained, + 5 regression tests in `src/server/stage4/__tests__/stage4Fixes.test.ts`). Each of the 5 new tests was confirmed to fail on the pre-fix code. Database-backed tests need a longer per-test timeout in this sandbox (`bunx vitest run --testTimeout=300000 --hookTimeout=300000`); with the 5 s default, slow database round-trips time out here both before and after these fixes. Biome clean for every changed file. `tsc --noEmit` reports only the platform's visual-editor config (`ve.vite.config.ts`), which is not app code.

Previous run (stage 4): 26 files, 256 tests.
Previous run (stage 3 review fixes): 22 files, 207 tests.

## Update 4 — application access approval and disabling (on AIS sign-in)

AIS keeps authentication. No password store, `AUTH_USERS`/`AUTH_SECRET` login, email-code sign-in, imported legacy passwords, hashes or bearer tokens were added. What was added is an **authorization** record per verified AIS principal. Nothing here is Live- or Browser-tested; mail used the 127.0.0.1 SMTP capture service and the model was simulated.

Why not platform membership alone: AIS app invitations decide who may open the app (`assertAppAccess` → `/api/v1/users/me`), but expose no pending/approve/decline queue, no request time/IP, no decision history and no app-side "disable" to this app. So the app keeps its own small record and AIS invitation checks still run first.

| Requirement | Code | Tests (run, passing) | Implemented | Controlled-tested |
|---|---|---|---|---|
| Tables `app_access` (principal id from the AIS session, verified email, name, `pending/active/disabled/declined`, request time, request IP from the shared trusted-IP resolver, decision actor/time, notice outcomes) and append-only `app_access_events` (action, actor, from→to, note, IP). No credentials of any kind | `src/server/db/accessSchema.ts`, migration 0012 | `access.test.ts` | Yes | Yes |
| Every request: AIS session (unchanged) → ALLOWED_EMAIL_DOMAINS (unchanged) → **application access must be `active`**. A first sign-in creates a `pending` request (one row per principal, `ON CONFLICT` so concurrent first requests create one row and one notice). Domain allowlisting never approves. Fails closed (503) if the record cannot be read | `resolveViewer`, `applicationAccess` (`src/server/core.ts`), `ensureAccess` | `access.test.ts` | Yes | Yes |
| Pending/declined/disabled get 403 with `code: access_pending/declined/disabled` and no client data; pages show an access screen (status, email, request time, platform **Sign out**) instead of the app | `TmShell` `AccessStateScreen` | `access.test.ts` (static) | Yes | Server side; screen not browser-tested |
| Applies everywhere `resolveViewer`/`requireViewer` already ran: every server function (`appService.ts`), dashboards/reports, CSV and PDF downloads, Settings mutations (`api4.ts`), inbox/message/state, email access log, Microsoft personal connection actions and its callback binding (`apiMs.ts`), chat/sessions, `/api/me`, `/api/locations`; `/healthz` shows office detail only to active viewers. Original checks (platform `requireAppAccess`, domain, email-admin, owner) are unchanged | `api.ts`, `api4.ts`, `apiMs.ts`, `appService.ts` | `access.test.ts`, `guards*.test.ts`, `integration5e.test.ts` (now includes `apiAccess.ts`) | Yes | Yes |
| Immediate disabling: no positive cache in the app gate — status is read from the database on every request, so the next request after "Disable" is refused while the AIS session is still signed in | `applicationAccess`, `accessStatusOf` | `access.test.ts` | Yes | Yes |
| Long-running chat: access rechecked before the turn, before every model step, before **every tool dispatch**, and before saving; plus a 2-second watcher on the stream that aborts the reply. On revocation: no further tool reads, nothing saved, error "access has been disabled" | `runChatTurn` `checkAccess`, `handleChat` | `access.test.ts` (disable mid-turn → second tool never runs, no save; next turn refused) | Yes | Yes |
| Settings → Accounts (account administrators only): pending first, Approve / Decline / Disable / Re-enable, request time and IP, decision actor/time, notice outcomes, administrator count, decision history | `src/components/tm/accounts.tsx`, `GET/POST /api/accounts` (`apiAccess.ts`) | `access.test.ts` | Yes | Server side; UI type-checked only |
| Server-side rules: actor must be in `ACCOUNT_ADMINS` (fallback `EMAIL_ADMINS` when absent), matched to the verified platform email, **and** currently active; platform write access for decisions; compare-and-set transitions; no decisions on one's own record (no self-approval, no self-disable); disabling refused if no other usable administrator would remain, serialized with an advisory lock (concurrent mutual disables → exactly one succeeds) | `decideAccess`, `assertAccountAdmin` | `access.test.ts` | Yes | Yes |
| Notices: new request → account administrators; approval → the person; through the existing SMTP mailer. No client data in either. Outcome (`sent` / `failed: …` / `skipped: …`) stored on the record, in history and shown in Settings | `notifyAdminsOfRequest`, `notifyApproved` | `access.test.ts` (capture service, forced 451 failure, mail unconfigured) | Yes | Yes |
| Bootstrap of existing users: only the reviewed list `ACCESS_BOOTSTRAP_MEMBERS` (full addresses; domains/wildcards rejected as configuration errors) and the configured account administrators are activated, once, at their next sign-in and only when no record exists; recorded as `bootstrap` with the config source as actor. Never re-enables a disabled/declined record. Unknown users, domain matches and Microsoft mailbox owners are **not** approved | `ensureAccess`, `parseAccessSettings` | `access.test.ts` | Yes | Yes |
| Public/background paths keep their own controls: `/healthz`, Microsoft invitation link page and callback, cron (`SYNC_CRON_SECRET`) | unchanged | `integration5e.test.ts` | Yes | Yes |

Deployment steps: (1) set `ACCOUNT_ADMINS`; (2) review the current platform members who legitimately used T Management and list them in `ACCESS_BOOTSTRAP_MEMBERS`; (3) deploy (migration 0012); (4) after those people have signed in once, remove `ACCESS_BOOTSTRAP_MEMBERS`. Everyone else appears as pending in Settings → Accounts.

### Original verification controls → authentication layer (AIS)

The original's six-digit codes, three code requests per email per hour, ten wrong guesses per email per hour, per-code expiry and attempt limits and per-IP throttling belong to sign-in, which AIS owns. This app does not implement custom OTP to imitate them.

| Original control | Status here |
|---|---|
| Six-digit email codes | **Platform-managed / unverified.** AIS performs sign-in; its method and code format are not documented to this app |
| 3 code requests per email per hour | **Unverified.** No AIS setting or documentation available to the app; confirm with AIS or record as a required configuration step |
| 10 wrong guesses per email per hour | **Unverified** (as above) |
| Per-code expiry / attempt limits | **Unverified** (as above) |
| Per-IP throttling of sign-in | **Unverified** (as above). The app has no sign-in endpoint to throttle |
| Session revocation | AIS invitations: the platform check caches a positive result for up to **15 seconds per server instance** (`ACCESS_CACHE_TTL_MS` in the read-only platform base). App-level Disable is immediate (no cache). Signing out uses the platform sign-out for this app only; it does not invalidate other AIS sessions |

Other limitations: the platform's own tRPC passthroughs (sign-out, connectors, workflows) are not gated by app approval; T Management does not use them to read client data. The access screen and Accounts panel have not been viewed in a browser. Request IP is the direct peer unless `CLIENT_IP_SOURCE` is configured (see Update 3).

Platform record: the app was registered with AIS as managing its own access (`rbac_enabled = true`), so the platform will warn before making it public.

Tests added: `src/server/access/__tests__/access.test.ts` (14). `integration5e.test.ts` now also scans `apiAccess.ts`. No existing assertion removed.

Not done (by instruction): Update 5.

## Update 3 — Email access log

A separate, append-only record of what signed-in people and their assistant read. The operational Graph-read audit (`ms_read_audit`) and the connection activity log (`ms_activity`) are unchanged and kept separate. Nothing here is Live- or Browser-tested; the model and mail/patient data were simulated.

| Requirement | Code | Tests (run, passing) | Implemented | Controlled-tested |
|---|---|---|---|---|
| Table `ms_access_log`: id, time, platform identifier + email, action, email id, mailbox id/address, query/question, result count, ≤50 returned email ids, patient ref (`office:patnum`), chat session, turn correlation, IP. No foreign keys, so message/mailbox/job cleanup can never prune it | `emailSchema.ts`, migrations 0010–0011 | `accessLog.test.ts` | Yes | Yes |
| Eight actions: `open`, `search`, `ask`, `agent_open`, `agent_search`, `agent_stats`, `agent_patient_search`, `agent_patient_record` | `recordAccess`, `email.ts`, `tools.ts`, `chat.ts` | `accessLog.test.ts` (each asserted) | Yes | Yes |
| Actor, mailbox ownership, chat session and IP come only from the server (platform session → `guard`, shared IP resolver, server-owned chat); model arguments carrying such fields are rejected as unknown fields | `apiMs.ts` `guard`, `ToolCtx.audit` | `accessLog.test.ts` | Yes | Yes |
| Limits: question first 300 characters, other query descriptions 200, whitespace collapsed, control characters dropped. Patient records logged as `office:patient-number` only. No subjects, bodies, attachments, record contents, tool results, credentials, codes or tokens | `clipText`, tool instrumentation | `accessLog.test.ts` (privacy assertions on every stored field) | Yes | Yes |
| Email page: opening a visible email logs `open`; a nonempty search logs `search` with its count; polling without text logs nothing; unauthorized reads log nothing | `getEmail`, `listEmails` | `accessLog.test.ts` | Yes | Yes |
| Assistant: an accepted question logs `ask` (with its authorized open email and mailbox) **before** the model sees anything; every tool read logs its `agent_*` action under the same chat session and turn correlation; the assistant's email read uses the shared reader with logging off, so no duplicate `open` | `runChatTurn`, `runTool`, `getEmail(..., { accessLog: false })` | `accessLog.test.ts` | Yes | Yes |
| Failed or cancelled chats keep the entries already written; still no partial conversation exchange is saved | `chat.ts` | `accessLog.test.ts` | Yes | Yes |
| If a required entry cannot be written, results are withheld: Email page → 503 "access could not be recorded"; tools → "unavailable" error to the model (no data); chat stops before the model is called | `AccessLogUnavailable`, `errorResponse`, `runTool` | `accessLog.test.ts` (writes blocked by a test-only constraint) | Yes | Yes |
| Search coalescing (same person and same mailbox only — "all my mailboxes" is its own scope): identical text within 10 minutes of the logged entry is not logged again; a refinement within 30 seconds of that search's last run (either text extends the other, case-insensitive) updates text/count/time. One transaction per search under a per-person+mailbox advisory lock, so concurrent requests cannot double-insert. This is the only update path; there is no edit/delete API | `recordSearch` | `accessLog.test.ts` (incl. 6 concurrent calls → 1 entry) | Yes | Yes |
| `GET /api/email/access-log?user=&before=&limit=&format=csv`: platform guard, then **EMAIL_ADMINS only** (403 otherwise); validated `user`, `before` (id cursor) and `limit` (1–200, default 50); newest first; person list for the filter. GET only (POST/PUT/DELETE → 405) | `handleAccessLog`, `listAccessLog`, `accessLogPeople`, route | `accessLog.test.ts`, `integration5e.test.ts` (route guard) | Yes | Yes |
| CSV: follows the person filter; streamed in 1,000-row cursor pages with **no row limit** (an error ends the download with a failure, never a silently short file); RFC 4180 quoting; cells beginning with `= + - @`, tab or CR are prefixed with `'`. Each export is itself recorded in the platform audit log | `accessLogCsvStream`, `csvCell` | `accessLog.test.ts` | Yes | Yes |
| Settings → Email access log (shown only to email administrators): loads on demand; person filter; date/time, person, action, mailbox/email or patient reference, query and count, returned email ids, chat and correlation, IP; "Show older" cursor paging; "Download CSV" for the current filter; empty/loading/error states | `src/components/tm/accessLog.tsx`, `settings.tsx` | type-checked; not browser-tested | Yes | Server side only |
| IP: one shared resolver for the access log, the platform audit log and any app-owned rate limit (the app currently has none). Default `CLIENT_IP_SOURCE=peer`: the direct connection address from the server runtime; `X-Forwarded-For`, `X-Real-IP` and `CF-Connecting-IP` are ignored because clients can set them. `x-forwarded-for` (with `TRUSTED_PROXY_HOPS`, taking the address appended by the outermost trusted proxy, never the client-written left side) or `x-real-ip` only when configured for a proxy that overwrites the header. CF-Connecting-IP is never accepted. Invalid values are recorded as unknown | `src/lib/clientIp.ts`, `requestClientIp`, `clientIp` | `accessLog.test.ts`, `stage1.test.ts` | Yes | Yes |

Unknown: whether the AIS proxy overwrites forwarding headers is not documented to this app, so the default records the direct peer (likely the platform proxy's address, or "unknown"). Once AIS confirms its proxy boundary, set `CLIENT_IP_SOURCE`/`TRUSTED_PROXY_HOPS` accordingly.

Tests changed: new `src/server/assistant/__tests__/accessLog.test.ts` (14). `stage1.test.ts`: the old "first X-Forwarded-For hop" assertion now expects untrusted forwarding to be ignored. Assistant tests pass a server-side chat correlation to tools.

Not done at the time (by instruction): Update 4.

## Update 2 — customer approval links and client-secret-independent token storage

Nothing here is Live- or Browser-tested; Microsoft was simulated with synthetic credentials (`fakeMicrosoft.ts`, which now also models overlapping client secrets during rotation).

| Requirement | Code | Tests (run, passing) | Implemented | Controlled-tested |
|---|---|---|---|---|
| `MS_CUSTOMER_TENANT_ID`: tenant GUID, normalized (trimmed, braces removed, lowercase). Absent/invalid → approval links disabled with a plain explanation (Settings, button tooltip, link page); personal connection unaffected; invalid value is a warning, not a startup error | `normalizeTenantId`, `parseMsSettings` | `update2.test.ts` | Yes | Yes |
| No generic fallback: the only admin-consent URL is `<login>/<MS_CUSTOMER_TENANT_ID>/v2.0/adminconsent` with scope `openid profile email offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read` — no `/.default`, application permission, send or write scope | `customerAdminConsentUrl`, `APPROVAL_SCOPE` | `update2.test.ts`, `integration5e.test.ts` (no organizations/common admin consent, no client credentials) | Yes | Yes |
| Any app user can create a link; 7-day expiry; random one-use token stored only as SHA-256; a new link revokes the previous unused one in the same transaction (`revoked_at`, migration 0009) | `createInvitation`, `readInvitation` | `update2.test.ts` | Yes | Yes |
| Link page lists the named permissions, says approval connects no mailbox and needs no T Management account; "Continue" creates a browser-bound, single-use, 15-minute state (HttpOnly, SameSite=Lax, path-scoped, Secure in production/https) | `handleMsConnectPage`, `INVITE_TEXT`, `startFromInvitation`, `flowCookie` | `update2.test.ts`, `guardsMs.test.ts` | Yes | Yes |
| Callback: browser binding, expiry, one use; declined/cancelled and missing `admin_consent=True` → "Approval not granted"; returned tenant must equal `MS_CUSTOMER_TENANT_ID` exactly (after normalization) — missing/malformed/different rejected, logged as `approval_tenant_mismatch` with only "missing"/"malformed"/"different tenant <guid>"; success consumes the invitation and records `delegated_approved` in one SQL statement | `completeCallback`, `finishDelegatedApproval` | `update2.test.ts` | Yes | Yes |
| The approval return is informational only: no token request, no mailbox, no stored authorization, no organization connection, no application access (verified: zero upstream requests and zero rows created) | `finishDelegatedApproval` | `update2.test.ts` | Yes | Yes |
| Personal connection unchanged: PKCE S256, nonce, signature, issuer, audience, expiry, server-established owner | `startPersonal`, `finishPersonal`, `verifyIdToken` | `update2.test.ts`, `ms.test.ts` | Yes | Yes |
| Stored authorization encrypted with a dedicated **`MS_TOKEN_ENCRYPTION_KEY`** (32 random bytes; required for Microsoft 365 to be "Configured"; invalid format is a configuration error). No platform key-management facility is exposed to this app, so the key lives in the platform's secret environment variables. AES-256-GCM; ciphertext `v2.<keyId>.<iv>.<ct+tag>`; version, key ID and purpose bound as authenticated data; key ID is an HMAC of the key, not the key | `src/server/ms/crypto.ts` | `ms.test.ts`, `update2.test.ts` | Yes | Yes |
| Rotating `MS_CLIENT_SECRET` alone does not change the storage key; tokens stay readable and refresh succeeds with the new secret | `keyRingOf` | `update2.test.ts` | Yes | Yes |
| Controlled upgrade (every mail-lane tick, resumable): rows not under the current key (legacy v1 keyed from a client secret, or v2 under `MS_TOKEN_ENCRYPTION_KEYS_PREVIOUS`) are decrypted with available old material (current `MS_CLIENT_SECRET`, `MS_TOKEN_LEGACY_CLIENT_SECRETS`, previous keys), re-encrypted, verified by decryption, then written by compare-and-swap on the original ciphertext; interruption leaves the original intact and the next run resumes | `src/server/ms/tokenUpgrade.ts`, `mailTick` | `update2.test.ts` (interruption + retry, re-run no-op, storage-key change) | Yes | Yes |
| Old key material unavailable: the row is kept as-is (never deleted), only that mailbox becomes "Reconnect required" with a plain reason, logged once; the software does not claim to recover it. Supplying the old secret later still allows the upgrade | `upgradeTokenEncryption`, `delegatedAccessToken` | `update2.test.ts` | Yes | Yes |
| Redaction: Settings shows only set/unset and counts (storage key, previous keys, legacy secrets, sign-ins pending upgrade for administrators); keys, secrets, tokens and plaintext never appear in APIs, logs or the client bundle (settings parsing stays string-only; crypto is server-only) | `msStatus`, `manifest.ts`, `microsoft.tsx` | `update2.test.ts`, `integration5e.test.ts` | Yes | Yes |

Upgrade procedure for an existing deployment: (1) generate `MS_TOKEN_ENCRYPTION_KEY` once (`openssl rand -base64 32`) and store it in the platform's secrets; (2) keep the **current** `MS_CLIENT_SECRET` unchanged until Settings shows 0 sign-ins pending upgrade; (3) only then replace the client secret. If the client secret was already replaced before step 2, put the former value(s) in `MS_TOKEN_LEGACY_CLIENT_SECRETS` until the count reaches 0, then remove them. Without the old value, affected mailboxes show "Reconnect required" and their owners reconnect.

Tests changed: new `src/server/ms/__tests__/update2.test.ts` (14). `ms.test.ts`: the encryption unit test now asserts client-secret independence; the former delegated-link test (authorize-endpoint style) is replaced by "disabled without MS_CUSTOMER_TENANT_ID" (full behaviour moved to `update2.test.ts`). Test settings now include a synthetic storage key.

Not done (by instruction): Update 3; no connection to or import from the client's old software.

## Update 1 — personal mailboxes only (organization feature removed)

Supersedes the Stage 5B/5C requirements for organization connections, shared-mailbox selection and directory synchronization (rows in the Stage 5B/5C sections below that describe those features are **historical**). Nothing here is Live- or Browser-tested.

| Requirement | Code | Tests (run, passing) | Implemented | Controlled-tested |
|---|---|---|---|---|
| Every mailbox is connected by its owner with delegated authorization (`openid profile email offline_access User.Read Mail.Read`); PKCE, OIDC validation, refresh rotation, reconnect and disconnect kept | `identity.ts`, `service.ts` | `ms.test.ts`, `retire.test.ts` | Yes | Yes |
| Removed: Connect/disconnect organization, organization approval links, directory search/selection, shared mailboxes, directory refresh, client-credentials tokens, `/.default` consent, `/users/<id>` mail reads | `apiMs.ts`, `service.ts`, `mail.ts`, `identity.ts`, `pages.ts`, `microsoft.tsx` | `retire.test.ts`, `guardsMs.test.ts`, `integration5e.test.ts` (no `client_credentials`/`/.default`/`adminconsent`/`appToken` in server code) | Yes | Yes |
| Obsolete endpoints (`org-start`, `org-disconnect`, `mailbox-add`, `mailbox-remove`, `/api/microsoft/directory`, invite `org_consent`) answer **410** with `code: "removed"`, before any work; old org-consent callbacks return "Feature removed" (410) without consuming the flow or requesting tokens; old org links show "no longer offered" | `REMOVED_ACTIONS`, `featureRemovedResponse`, `completeCallback`, `readInvitation` | `retire.test.ts` (zero upstream requests, flow unchanged) | Yes | Yes |
| Central enforcement: token requests only for delegated grants with the delegated scopes; Graph `GET` only under `/me`; mail gateway opens only active personal mailboxes with an owner and validates continuations as `/me` (or Graph's own-account form) Inbox delta only; background sync refuses nonpersonal mailboxes before any request | `tokenRequest`, `isOwnGraphUrl`, `openMailbox`, `validContinuation`, `mailRead`, `dueMailboxes` | `retire.test.ts`, `mail.test.ts` | Yes | Yes |
| Visibility predicate is personal + owner only (no administrator exception); excludes former organization rows by kind, so they are unreadable before, during and after retirement — inbox list/search/count/detail/state, Settings status, all three assistant email tools and saved-chat context | `visibleMailboxSql` (used by `email.ts`, `service.ts`, `assistant/tools.ts`, `assistant/chat.ts`) | `retire.test.ts` (before/after), `assistant.test.ts` | Yes | Yes |
| Email administrators: personal connection/status metadata, Check now and disconnect; never message contents | `msStatus`, `disconnectPersonal`, `requestMailboxCheck` | `retire.test.ts`, `ms.test.ts` | Yes | Yes |
| Idempotent retirement at startup (mail lane boot, even without Microsoft credentials, once per process): organization mailboxes → `retired` and sync cursors cleared; queued/running `msdir` and organization `mail` jobs cancelled; directory job unscheduled; open org-consent invitations expired; unfinished org flows consumed; organization connections → `retired`; one `organization_feature_retired` activity entry ever. Messages, read audit, directory copy and activity are kept as inaccessible archives; personal mailboxes, tokens and cursors untouched; re-run changes nothing | `src/server/ms/retire.ts`, `mailTick`, `mailLaneTick` | `retire.test.ts` (counts, snapshot equality on re-run, personal rows unchanged) | Yes | Yes |
| Personal synchronization continues normally after retirement; stale directory jobs are never claimed (`msdir` no longer a mail-lane kind) | `mail.ts` | `retire.test.ts`, `mail.test.ts` | Yes | Yes |
| `MS_TENANT_ID` deprecated (no organization/application effect; if set only restricts personal sign-in to that tenant; warning shown); `DIRECTORY_REFRESH_HOURS` obsolete (ignored, schedules nothing, warning shown); Settings card and manifest updated | `msSettings.ts`, `manifest.ts`, `microsoft.tsx` | `retire.test.ts`, `ms.test.ts` | Yes | Yes |
| No schema migration needed (status values are text); database not reset; no client-data migration or production cutover performed | — | `drizzle-kit generate`: no changes | Yes | n/a |

Tests changed: new `src/server/ms/__tests__/retire.test.ts` (10). `ms.test.ts`, `mail.test.ts` and `assistant.test.ts` previously created organization connections/shared mailboxes; those fixtures now use a second **personal** mailbox (or a legacy organization row, to prove it is unreadable), and the organization-only assertions were replaced by "removed" assertions. `guardsMs.test.ts`/`integration5e.test.ts` now treat `/api/microsoft/directory` as a documented 410 endpoint.

Not done (by instruction): Update 2; client-data migration; production cutover.

## Final functionality matrix (Stage 5E)

Status words: **Implemented** (code present and wired) · **Controlled-tested** (automated tests against synthetic Postgres schemas, a simulated Open Dental, simulated Microsoft identity/Graph, a simulated streaming model and a 127.0.0.1 SMTP capture service) · **Browser-tested** · **Live-tested** · **Unavailable** · **Deferred**.
Across all rows: **Browser-tested = pending** (Playwright reports Chromium missing in this sandbox; no screen was viewed) and **Live-tested = no** (no Open Dental keys, Microsoft app registration, Anthropic key or real mail server has been supplied). No real Open Dental, Microsoft, model or mail-server integration is claimed tested.

| # | Feature | Code | Tests (actually run, all passing) | Implemented | Controlled-tested | Browser | Live | Limitations |
|---|---|---|---|---|---|---|---|---|
| 1 | Office configuration; 13 reference offices | `src/lib/offices.ts`, `src/lib/config.ts` | `src/lib/__tests__/stage1.test.ts`, `samples.test.ts` (all 13 on the SnapShot) | Yes | Yes | Pending | No | Offices stay "awaiting keys" until OD keys are set |
| 2 | Platform sign-in, ALLOWED_EMAIL_DOMAINS, production checks | `src/server/core.ts` (`resolveViewer`), `src/lib/config.ts`, `src/routes/__root.tsx` | `stage1.test.ts`, `root.test.tsx`, `guards*.test.ts`, `integration5e.test.ts` (every server route guarded or self-controlled) | Yes | Yes | Pending | No | Platform account management is AIS's, not the app's |
| 3 | Thirty dental resources, office isolation, dedupe, immutable published snapshots | `src/lib/resources.ts`, `src/server/sync/store.ts`, DB `od_publish` | `src/server/sync/__tests__/sync.test.ts`, `reports.db.test.ts` | Yes | Yes | n/a | No | Resource field names follow the Open Dental API documentation; unverified against a live office |
| 4 | Full/incremental sync, repair/completeness, jobs, restart recovery, external cron | `src/server/sync/engine.ts`, `runner.ts`, `queue.ts`, `runtime.ts`, `/api/cron/tick` | `sync.test.ts`, `client.test.ts`, `integration5e.test.ts` (cron and boot wiring of every lane) | Yes | Yes | n/a | No | In-process timers are verified by wiring tests, not by running a long-lived server |
| 5 | Nine dashboard tabs; FEATURE_EXTENDED_TABS / API visibility | `src/lib/tabs.ts`, `src/components/tm/office-tabs.tsx`, `filterSections` | `reports.test.ts`, `stage1.test.ts` | Yes | Yes (logic) | Pending | No | — |
| 6 | Original dashboard measures, date ranges, provider selection, charts, CSV (incl. Patients: assigned providers, email/wireless/home phone counts) | `src/lib/reports/*`, `src/components/tm/report-ui.tsx` | `reports.test.ts`, `reports.db.test.ts`, `stage5a.test.ts` | Yes | Yes | Pending | No | Charts not visually reviewed |
| 7 | Ledger, payment reconciliation, AR aging | `src/server/reports/ledger.ts`, `ar.ts`, `src/lib/reports/finance.ts` | `reports.db.test.ts`, `stage4Fixes.test.ts` | Yes | Yes | Pending | No | — |
| 8 | Daily SnapShot, whole-month Projected, 14 prior-year months, working days, immutable cutoff sheets, PDF/CSV | `src/lib/stage4/snapshot.ts`, `src/server/stage4/snapshot.ts`, `cutoff.ts`, `caches.ts`, `snapshotPdf.ts` | `snapshot.test.ts`, `ops.test.ts`, `stage4Fixes.test.ts`, `stage5a.test.ts`, `samples.test.ts` | Yes | Yes | Pending (PDF inspected) | No | Prior-year figures need 14 months of upstream history |
| 9 | Payroll calendars, current/frozen reports, daily detail, comparisons, once-only freezes | `src/lib/stage4/payroll.ts`, `src/server/stage4/payroll.ts`, `/payroll` | `ops.test.ts`, `stage4Fixes.test.ts`, `delivery.test.ts` | Yes | Yes | Pending | No | — |
| 10 | Scheduled report types, creator + extras, manual runs, delivery history, technical alerts | `src/server/stage4/playbooks.ts`, `mail.ts`, `ops.ts` | `delivery.test.ts` (SMTP capture service only) | Yes | Yes | Pending | No | No real mail server used |
| 11 | Morning PDF: operatory headers/colours, gross/net, appointment-based provider totals, broad blockouts, overlaps, unavailable offices, `[INCOMPLETE]` | `src/server/stage4/morning.ts`, `playbooks.ts` | `delivery.test.ts`, `stage5a.test.ts`, `stage4Fixes.test.ts`, `samples.test.ts` | Yes | Yes | PDF inspected | No | — |
| 12 | Exact original QR62314 execution/parsing; copy checks | `src/server/reports/qr62314.ts`, `sql/qr62314.sql`, `src/server/stage4/checks.ts` | `qr62314.test.ts` (checksum, unnamed/base64/formatted/percent columns, retries), `delivery.test.ts` (emulated execution, copy check) | Yes | Yes (against a Postgres emulation of the script) | n/a | No | Whether Open Dental's ShortQuery accepts the multi-statement script, and the exact renamed column keys, are unverified |
| 13 | Microsoft personal connections, delegated approval link, reconnect/disconnect (organization connections, organization links and directory selection removed in Update 1) | `src/server/ms/identity.ts`, `service.ts`, `src/services/apiMs.ts`, `/microsoft/*`, `src/components/tm/microsoft.tsx` | `ms.test.ts`, `guardsMs.test.ts`, `integration5e.test.ts` | Yes | Yes (simulated identity/Graph) | Pending | No | No Microsoft auth library installed: protocol implemented with `jose`; refresh tokens keyed from MS_CLIENT_SECRET |
| 14 | Durable background Inbox sync, retained messages, visibility, freshness | `src/server/ms/mail.ts`, `runtime.ts` | `mail.test.ts` | Yes | Yes (simulated Graph) | n/a | No | Quoted-history detection is heuristic |
| 15 | Inbox search/reader/quoted history; responsive navigation | `src/components/tm/email.tsx`, `src/server/ms/email.ts`, `/email` | `mail.test.ts` (server paths, zero Graph calls) | Yes | Server side only | Pending | No | UI compiles and builds; not viewed |
| 16 | Five assistant tools, patient index, fixed-field patient records, private streamed chat, original policy | `src/server/assistant/*`, `src/components/tm/assistant.tsx` | `assistant.test.ts`, `guardsMs.test.ts` | Yes | Yes (simulated model) | Pending | **Unavailable** until `@anthropic-ai/sdk` is installed and AIS_ANTHROPIC_API_KEY set | Model `claude-opus-5-5` and `output_config.effort` unconfirmed |
| 17 | Configuration, redacted Settings, deployment and operations docs | `src/lib/manifest.ts`, `src/lib/*Settings.ts`, `.env.example`, this document | `stage1.test.ts`, `ms.test.ts`, `assistant.test.ts`, `integration5e.test.ts` (no secrets or server modules in client code; build bundle grep) | Yes | Yes | Pending | n/a | — |

### Stage 5E verification performed

- Integration: every `/api/*`, `/microsoft/*` and `/healthz` handler is checked automatically to apply the platform viewer guard, or its own documented control (cron secret, invitation token, single-use browser-bound flow, health probe). Email administrator, mailbox-owner and chat-owner checks are enforced in the services and covered by `ms.test.ts`, `mail.test.ts` and `assistant.test.ts`.
- Lanes: cron wake-up (`/api/cron/tick`) now also triggers the patient-index lane (previously boot/timer only). Dental sync, reports, operations, mail and patient index each have their own re-entrancy flag and never wait on each other. Mail and patient index start even when SYNC_ENABLED=false.
- Read-only: delegated scopes are exactly `openid profile email offline_access User.Read Mail.Read`; application consent is `/.default` for User.ReadBasic.All and Mail.Read; no send/write scope or method exists; the Open Dental client allows only GET and the ShortQuery PUT (single SELECT, or the checksum-verified QR62314 asset). Reply drafts exist only as assistant text in the app.
- Secrets: the production client bundle contains setting *names* only (the Settings manifest) — no values, token handling, SQL, policy text or the QR62314 asset (checked by searching `.output/public`).
- Migrations: 0006–0008 only add email/assistant objects (asserted: none touch report artifacts, sends, cutoffs or dental tables). All 9 migrations apply to fresh isolated schemas in every database test. The development database currently holds **no frozen reports** (no live data yet), so preservation of existing frozen reports is verified by tests (`insertFrozen` never overwrites; migration audit), not by comparing real saved reports.
- PDFs: `docs/samples/daily-snapshot-sample.pdf` (13 offices, one unavailable, totals and summary) and `docs/samples/morning-schedule-sample.pdf` (11 used of 12 operatories with no empty column, overlap lanes, gross ≠ net in headers/body/provider totals, a broad lunch blockout across used columns, a narrow meeting blockout, read time, an unavailable-office page) were rendered from synthetic data and inspected as rendered pages. Found and fixed: the SnapShot footnote still described Projected as month-to-date; it now says whole month.
- Browser: not available (Chromium missing). Overview, office tabs, Payroll, Settings and Email at desktop/mobile sizes and light/dark themes remain **pending**.
- Retained tests: the 261 tests of the Stage 4 review run are all still present and passing, except one replaced in Stage 5A as instructed ("baseline SQL is independent of the ledger SQL" tested the removed rewritten baseline; it was replaced by the QR62314 checksum/parsing tests). One Stage 3 assertion that read an unordered first row was made deterministic in 5A. No assertion was removed to obtain a green result, and no test is skipped.

### Remaining differences from the specification

1. **Live verification**: nothing has been run against real Open Dental, Microsoft 365, Anthropic or an SMTP server.
2. **Browser review**: no screen (including the Email page and Microsoft card at mobile size or in dark theme) has been viewed.
3. **Anthropic SDK**: added to `package.json` but not installed here (the lockfile updates on the next install). The assistant reports "unavailable" until installed and keyed. `claude-opus-5-5` availability and the effort parameter are unconfirmed.
4. **Microsoft authentication library**: none installed (MSAL unavailable); authorization code + PKCE + OIDC implemented directly with `jose` token verification.
5. **QR62314 on a live server**: the exact script runs through a trusted path, but whether Open Dental's ShortQuery endpoint accepts a multi-statement script, and how it names repeated unnamed columns, is unverified. Provider code counts are stored, not compared (no application equivalent).
6. **Token key coupling** (resolved in Update 2): stored sign-ins use `MS_TOKEN_ENCRYPTION_KEY`; losing *that* key (not the client secret) makes mailboxes "Reconnect required".
7. **Former organization consent** (Update 1): the app no longer uses it, but any application consent granted earlier still exists in the customer's Microsoft Entra tenant until an administrator removes it there.
8. **Email**: Inbox folder only (other folders are not read), as specified; quoted-history detection is pattern based; attachments are flagged, not read.
9. **Phone matching**: last 7–10 digits (original behaviour), so different numbers sharing those digits can both match.
10. **Message↔patient index table** (`ms_patient_index`) exists but is not populated; the assistant matches patients on demand instead.
11. **Timers**: in-process intervals (mail 15 s, patient index 5 min, operations 1 min) are verified by wiring tests, not by running a long-lived server; deployments should also call `/api/cron/tick`.

## Configuration and handover

All settings are server-side environment variables; changes take effect after restart. Settings shows only whether each is set. Until secrets are added the app runs normally and shows: offices "awaiting keys", report email "held" (SMTP), Microsoft 365 "Not configured", and the email assistant "unavailable".

### Required for production
| Setting | Purpose | Default |
|---|---|---|
| `PUBLIC_URL` | Public https address of the app (Microsoft redirect base) | — |
| `OD_LOCATIONS` + `OD_LOC_<PREFIX>_DEVELOPER_KEY` / `_CUSTOMER_KEY` (optional `_NAME`) | Offices and their Open Dental keys (PREFIX = office name in UPPER_CASE words joined by `_`) | — |
| `ALLOWED_EMAIL_DOMAINS` | Restrict sign-in to these email domains | any invited user |
| `SYNC_CRON_SECRET` | ≥ 24 characters; external scheduler calls `POST <PUBLIC_URL>/api/cron/tick` every 5–10 minutes with `Authorization: Bearer <secret>` | — (cron endpoint disabled) |
| `SMTP_SERVER`, `SMTP_PORT` (587 STARTTLS or 465 TLS), `SMTP_USERNAME` (From address), `SMTP_PASSWORD` | Report delivery | smtp.gmail.com / 587 |
| `DATA_ALERT_EMAILS` | Technical alerts (incomplete sheets, unreadable offices, check findings, delivery failures) | alerts only logged |

### Microsoft 365 (optional until mailboxes are wanted)
| Setting | Purpose | Default |
|---|---|---|
| `MS_CLIENT_ID` | Application (client) ID | — (Not configured) |
| `MS_CLIENT_SECRET` | Client secret value (may be rotated freely after Update 2's upgrade completes) | — |
| `MS_TOKEN_ENCRYPTION_KEY` | **Required.** Stable 32-byte storage key for sign-ins: `openssl rand -base64 32` (or 64 hex chars). Keep it in the platform secrets; losing it means every mailbox must reconnect | — (Not configured) |
| `MS_TOKEN_ENCRYPTION_KEYS_PREVIOUS` | Former storage keys during a key change (comma-separated); remove when 0 pending | — |
| `MS_TOKEN_LEGACY_CLIENT_SECRETS` | Former client secrets, only if replaced before the Update 2 upgrade finished | — |
| `MS_CUSTOMER_TENANT_ID` | Your organization's tenant GUID; enables the IT approval link (named delegated permissions only) | — (links disabled) |
| `MS_TENANT_ID` | **Deprecated** (Update 1): no longer activates an organization connection or application authorization; if set, only restricts personal sign-in to that tenant | any organization |
| `MS_LINK_AUTHORITY` | `organizations` or `common` | `organizations` |
| `EMAIL_ADMINS` | Comma-separated platform account emails that may view personal mailbox connection status, queue checks and disconnect mailboxes — never read other people's mail | none |
| `MAIL_POLL_SECONDS` | Mailbox poll interval | 60 |
| `MAIL_BACKFILL_DAYS` | First-import window | 30 |
| `DIRECTORY_REFRESH_HOURS` | **Obsolete** (Update 1): ignored; schedules nothing | — |
| `MS_LOGIN_URL`, `MS_GRAPH_URL` | **Test-only** endpoint overrides; ignored (with a warning) in production | Microsoft endpoints |

Microsoft app registration (Microsoft Entra ID → App registrations):
1. Supported account types: accounts in any organizational directory.
2. Redirect URI (platform "Web"): **`<PUBLIC_URL>/microsoft/approved`** — exactly, for example `https://tm.example.com/microsoft/approved`.
3. Certificates & secrets: create a client secret; set `MS_CLIENT_ID` and `MS_CLIENT_SECRET`.
4. API permissions, Microsoft Graph:
   - Delegated (personal mailboxes): `openid`, `profile`, `email`, `offline_access`, `User.Read`, `Mail.Read`.
   - **No application permissions.** Remove any previously added application `User.ReadBasic.All` / `Mail.Read` permissions and revoke their admin consent (Update 1).
   - Do **not** add send/write permissions; the app never uses them.

### Email assistant (optional)
| Setting | Purpose | Default |
|---|---|---|
| `AIS_ANTHROPIC_API_KEY` | Anthropic API key (server-only) | — (assistant unavailable) |
| `EMAIL_MODEL` | Model identifier; availability is confirmed before use; no fallback model | `claude-opus-5-5` |
| `EMAIL_CHAT_EFFORT` | `low`, `medium` or `high` | `medium` |

Also run a package install so `@anthropic-ai/sdk` (listed in `package.json`) is installed.

### Other optional settings
`CLIENT_IP_SOURCE` (`peer`; see Update 3 before changing), `TRUSTED_PROXY_HOPS` (1), `PLAYBOOK_TZ` (America/New_York), `FEATURE_EXTENDED_TABS` (false), `OD_BASE_URL`, `OD_TIMEOUT_MS`, `OD_RETRIES`, `OD_CONCURRENCY`, `SYNC_ENABLED`, `SYNC_*` cadences, `LEDGER_ENABLED`, report/Stage 4 timing settings, `DATA_CHECKS`, `REPORT_CHECK_TIME`, `COPY_CHECK_TIME` — each listed with its default, range and purpose in Settings → Configuration manifest and in `.env.example`.

### Operations
- Background lanes start at server boot (after `SYNC_BOOT_DELAY_SECONDS`): dental sync, reports, operations (cutoffs/deliveries/freezes/checks), mail, patient index. The external cron call wakes all of them. Page and assistant reads use stored data only.
- Logs contain error classes, statuses and counts only — never tokens, secrets, message bodies, SQL parameters or database URLs.
- Database: `bun run db:migrate` applies migrations; `bun run db:status` lists tables. Migrations 0006–0008 add the Microsoft, mail and assistant tables.
- After credentials are added: verify one office sync, the QR62314 reconciliation, one Microsoft personal connection, one mailbox import, an assistant question, and one SMTP delivery — none of these has been live-tested yet.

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

## Stage 4 — Daily SnapShot, payroll, morning schedule, report emails, data checks

### 1. Shared report infrastructure

| Requirement | Implementation | Status |
|---|---|---|
| Durable artifacts record type, period, creation time, responsible account/job, source times, office coverage, financial source, completeness, intended cutoff, actual capture, frozen | `report_artifacts` extended (`period_key`, `job_ref`, `cutoff_at`, `captured_at`, `source_times`, `office_coverage`, `financial_source`, `completeness`, `complete`, `late`); migration `0005` | Implemented · Controlled-tested |
| Frozen artifacts unique per (kind, format, period) and never overwritten | partial unique index `report_artifacts_frozen_uq` + `INSERT … ON CONFLICT DO NOTHING` (`insertFrozen`) | Implemented · Controlled-tested (two concurrent freezes → one row) |
| Storage of JSON/CSV/PDF | JSON and CSV as text, PDFs as base64 text in Postgres. Object storage was not provisioned: artifacts are small (one-page sheet ≈ 15 KB) | Implemented (platform object storage not needed at this size; see limitations) |
| Branded readable PDFs, no new visual design | Dependency-free PDF writer (Helvetica, WinAnsi, vector shapes) with the existing wordmark (brand square “T”, T Management, tagline, `#013066`) | Implemented · Controlled-tested · samples in `docs/samples/` |
| Correct CSV escaping; unavailable never 0 | RFC 4180 + formula guard reused; unavailable written as `unavailable` | Implemented · Controlled-tested |
| Practice timezone default America/New_York | `zonedInstant` / `practiceClock` (DST-safe) | Implemented · Controlled-tested (Dec and Jul, March DST) |
| Page reads use stored data only; only background jobs read Open Dental | caches filled by `np` / `prior` / `sched` / `ledger` jobs and the capture job; page/API code imports no Open Dental client (static test) and makes no external request (fetch spy + synthetic-service request counter) | Implemented · Controlled-tested |

### 2. Daily SnapShot

| Requirement | Implementation | Status |
|---|---|---|
| Overview card: date (default practice today), Show current figures, Download PDF, Export CSV, sortable headings with remembered sort, refresh every 5 min | `DailySnapshotCard` (`src/components/tm/stage4.tsx`); sort kept in browser storage (a UI preference, not data) | Implemented. Browser check not possible here |
| Per-office columns incl. projected production on today's sheet | `officeRow` (`src/server/stage4/snapshot.ts`) | Implemented · Controlled-tested |
| Reference-office mapping; unconfigured / awaiting keys / unavailable identified, never zero | states `unconfigured`, `pending`, `unavailable`, `partial`; values null; banner + PDF “DATA INCOMPLETE” | Implemented · Controlled-tested |
| Production = Tot Prod; collections = patient splits + insurance checks by CheckDate (not Total Income); complete ledger preferred; raw fallback with notice | `officeFinancials` | Implemented · Controlled-tested (collections 1130 vs Ins Income 999 ignored) |
| New patients = first completed appointment ever, upstream aggregate | `S4_SQL.newPatients` (MIN(AptDateTime) over AptStatus 2 per patient) | Implemented · Controlled-tested (creation date, first procedure and IsNewPatient all ignored) |
| New-patient cadence 30 min / 6 h / ≈weekly for ten earlier months; recount at cutoff preparation | `dueNpMonths`, cutoff `prepareCutoff` queues a forced recount, capture recounts again | Implemented · Controlled-tested |
| Working days: explicit per YYYY-MM (prior-year too), closed dates, weekdays otherwise, elapsed capped | `monthWorkingDays`, `elapsedWorkingDays`, Settings editor | Implemented · Controlled-tested |
| Totals, daily average, monthly projection, annualized; ratios recomputed; zero denominators unavailable | `assembleSheet` | Implemented · Controlled-tested |
| Prior-year: cached read-only production (fees×units + adjustments − received/supplemental write-offs) per office/month, 7-day age, 6-hourly upkeep, overrides (production / working days / daily) take priority, derived daily average, saved sheets keep the captured comparison | `fetchPriorYear`, `duePriorMonths`, `priorYearFigures` | Implemented · Controlled-tested |
| Projected production (today only): completed month net production + Scheduled-appointment TP work; ProcFee×(UnitQty+BaseUnits) − Discount − DiscountPlanAmt − cap estimates (8) − PPO estimates (6) only with `ReportPandIschedProdSubtractsWO`; override when set; fees once; 15-min refresh + at cutoff | `S4_SQL.schedFees` / `schedWriteoffs`, `scheduledNet` | Implemented · Controlled-tested (two estimates on one procedure, past-but-Scheduled included, next month / completed excluded, preference on/off) |
| CSV in UI order, Totals, cents, no summary rows; PDF/email in production order, one page | `snapshotCsv`, `renderSnapshotPdf` | Implemented · Controlled-tested |
| Default order MTD production desc, unavailable last; repeated clicks reverse | `sortOffices`, `nextSort` | Implemented · Controlled-tested |

### 3. Daily cutoff and historical sheets

| Requirement | Implementation | Status |
|---|---|---|
| One cutoff sheet per date; cutoff = send time or earlier “Figures as of” | `snapshot_cutoffs` (earliest wins), registered from Daily SnapShot schedules | Implemented · Controlled-tested |
| Weekly/monthly use period-ending date | weekly → day before the send day; monthly → last day of previous month (`snapshotReportDate`) | Implemented |
| Preparation 3 h before, every 10 min, max 180 min; queue office updates, repairs, recounts; full rebuild only if expected to finish before cutoff | `advanceCutoffs`, `prepareCutoff` (uses the last full rebuild's duration × 1.25) | Implemented · Controlled-tested |
| At cutoff: fresh ledger, new patients, scheduled production; retry unavailable offices every 2 min for 10 min | `runCapture` + job `defer` | Implemented · Controlled-tested |
| Fallback: regular read from preceding hour, else last pulled data with notices; unknown stays unavailable; reasons + remedies recorded | `runCapture` finalize | Implemented · Controlled-tested |
| Page, PDF and email use the same saved sheet; later postings don't change it; live=1 bypasses; past dates without artifacts computed | `getSheet`, `sheetFromArtifact` | Implemented · Controlled-tested |
| Restart across cutoff captures on return and records the later time | boot tick → `advanceCutoffs` → capture; `late` flag + notice | Implemented · Controlled-tested |
| Not “complete” because a PDF exists | `complete` derived from office states only | Implemented · Controlled-tested |

### 4. Payroll reporting

| Requirement | Implementation | Status |
|---|---|---|
| Payroll page: monthly, configured pay period, custom range; offices with provider rows and totals; provider selection; daily detail ≤92 days; summary and daily CSV; current vs frozen; changes since frozen (Δ Tot Prod, Δ Total Income) | `src/routes/_protected/payroll.tsx`, `buildPayrollReport`, `payrollDeltas`, CSV builders | Implemented · Controlled-tested (logic). Browser check not possible here |
| Stage 3 provider definitions and unavailable handling reused | `providerReportFor` | Implemented |
| Monthly freeze day 1–28 at 06:00; weekly / biweekly / semimonthly / explicit (≤62 days); 1–14 day freeze delay | `validatePayrollSettings`, `payPeriodsBetween` | Implemented · Controlled-tested (1 & 16, 9 & 24 examples) |
| Freeze workflow: queue 90 min before; require post-period refresh, wait ≤3 h; stale offices recorded; exactly once; never rebuilt; calendar changes keep freezes; >7 days missed not automatic; manual Freeze now for eligible ended periods; future / frozen / custom / unconfigured rejected; manual late labelled | `advanceFreezes`, `freezeEligibility`, `freezePeriod`, `listPeriods` | Implemented · Controlled-tested |

### 5. Morning schedule PDF

| Requirement | Implementation | Status |
|---|---|---|
| Tabloid landscape (1224×792 pt), one page per office in acronym order; direct read-only queries at send time | `readOfficeSchedule`, `renderMorningPdf` | Implemented · Controlled-tested |
| Operatories in source order; columns only with appointments or operatory-specific blockouts; office-wide blockouts add no columns; missing operatories get fallback columns | `layoutSchedule` | Implemented · Controlled-tested |
| Pattern length × 5 min; overlapping appointments in lanes; time grid | `layoutSchedule` lanes per overlap cluster | Implemented · Controlled-tested |
| Statuses Scheduled / Complete / ASAP only | `AptStatus IN (1, 2, 4)` | Implemented · Controlled-tested (broken, planned, note excluded) |
| First name + last initial; only `LEFT(LName, 1)` queried; Dr. Lastname / hygienist full name; no goals or confirmation dots | `patientLabel`, `providerLabel` | Implemented · Controlled-tested (surnames absent from queries and PDF) |
| Production: gross incl. units − estimated/actual write-offs; procedure adjustments only with `ApptModuleAdjustmentsInProd`; hygiene assignments preserved; office/provider totals; procedure descriptions; provider / override / blockout colours, types, notes | `buildSchedule` | Implemented · Controlled-tested |
| Retry once after 1 min; keep page with a plain-language error; technical detail to DATA_ALERT_EMAILS; scheduled sends skip empty days, Run now sends | `composeMorning` | Implemented · Controlled-tested |

### 6. Playbooks and SMTP

| Requirement | Implementation | Status |
|---|---|---|
| Settings: create, list, edit, delete, enable/disable, Run now | `PlaybooksPanel` + `/api/playbooks*` | Implemented. Browser check not possible here |
| Metrics: Daily SnapShot PDF, frozen payroll, AR aging (body + CSV with read dates), morning schedule, Production & Collections per office; cadences per metric (morning daily only); payroll sends each newly frozen period once | `METRICS`, metric composers in `src/server/stage4/playbooks.ts` | Implemented · Controlled-tested |
| Scheduler every minute in practice time; durable jobs, leases, retries, duplicate prevention; external `/api/cron/tick` also wakes it | `opsTick` (own lane, 60 s), ops job kinds `capture`/`playbook`/`freeze`/`check` on the shared `jobs` table; `playbook_sends` unique (schedule, period) | Implemented · Controlled-tested (scheduler step and drain; the in-process timer itself is not unit-tested) |
| Recipients: creator's account email mandatory, resolved server-side, cannot be removed or redirected; ≤25 extras | `validatePlaybook`, `deliveryList`; API rejects creator changes | Implemented · Controlled-tested |
| Persisted schedule, next due, preparation state, cutoff, sending state, attempts, last result/error, sent period and artifact | `playbooks`, `playbook_sends` | Implemented · Controlled-tested |
| Run now: SnapShot uses stored/saved figures only; morning schedule reads directly | per-metric composers | Implemented · Controlled-tested (no Open Dental request for SnapShot Run now) |
| SMTP_SERVER/PORT/USERNAME/PASSWORD, STARTTLS (implicit TLS on 465), credentials server-side | `src/server/stage4/mail.ts` (Node `net`/`tls`; plain text refused except to a loopback capture service) | Implemented · Controlled-tested (capture service) · Awaiting secrets |
| Incomplete SnapShot: `[DATA INCOMPLETE]` subject; body and PDF name affected offices; details to DATA_ALERT_EMAILS | `composeSnapshot`, `sendAlert` | Implemented · Controlled-tested |

### 7. Report reconciliation and copy checks

| Requirement | Implementation | Status |
|---|---|---|
| Scheduled (23:45 / 03:30) and manual runs; no overlapping runs | `advanceChecks`, unique running index + job dedupe | Implemented · Controlled-tested |
| ~~Independent rewritten baseline~~ — replaced in Stage 5A by the original QR62314 (see Stage 5A §1) | — | Superseded |
| Current / MTD / YTD comparisons incl. provider net production; >0.005 or any count difference = finding; discrepancies preserved | `applicationFigures`, `compareFigures` | Implemented · Controlled-tested (collections and new-patient definition differences reported, not redefined) |
| Formatted amounts and base64 printable columns | `baselineValue`, `baselineText` | Implemented · Controlled-tested |
| Copy check inside advertised windows (payments window, payment splits, appointment window, census-wide adjustments when complete); drill-down by record ID; missing / outdated / removed; newer not a finding; examples, timestamps, per-office status | `copyCheckOffice` | Implemented · Controlled-tested |
| Not claimed: deleted-payment splits, roster-scoped procedure/claim-procedure histories, documents/notes/sheets | `COPY_NOT_COVERED`, shown in UI | Implemented |
| Findings on Overview and office pages; alerts to DATA_ALERT_EMAILS | `DataChecksPanel` | Implemented · Controlled-tested (alert); UI not browser-checked |

### 8. API and configuration

All endpoints implemented with the shared viewer/domain/configuration checks; mutations also require write access (`requireAppAccess("write")`). Verified by a static guard test and by curl (401 signed out, 405 wrong method):
`GET /api/daily-snapshot?date=&live=1`, `GET /api/daily-snapshot.pdf?date=&live=1`, `GET/PUT /api/daily-snapshot/settings`, `GET /api/payroll/periods`, `GET/PUT /api/payroll/settings`, `GET /api/payroll/report`, `GET /api/payroll/report.csv`, `POST /api/payroll/freeze`, `GET /api/playbooks/metrics`, `GET/POST /api/playbooks`, `PUT/DELETE /api/playbooks/:id`, `POST /api/playbooks/:id/run`, `GET /api/data-checks`, `POST /api/data-checks/run?kind=report|copy`.

Settings page, `.env.example` and the manifest now include SMTP_* (no longer “reserved”), DATA_ALERT_EMAILS, DATA_CHECKS, REPORT_CHECK_TIME, COPY_CHECK_TIME, COPY_CHECK_DAYS, SNAPSHOT_PREP_*, SNAPSHOT_CUTOFF_*, SNAPSHOT_FALLBACK_READ_MINUTES, NEW_PATIENTS_*, PRIOR_YEAR_*, SCHEDULED_PRODUCTION_MINUTES, PAYROLL_FREEZE_*, MORNING_SCHEDULE_RETRY_SECONDS, PLAYBOOK_SEND_*. Existing LEDGER_* settings are reused (no duplicate ledger variables). Invalid values are startup errors; SMTP gaps are warnings.

### Stage 4 — review fixes

| Finding | Fix | Status |
|---|---|---|
| A cutoff captured late (e.g. Dec 23's on Dec 24) replaced the shared ledger month and new-patient cache with figures through the reporting date, dropping newer days | The cutoff refresh reads through the actual current practice day (never earlier than the reporting date), so the shared ledger month and new-patient days keep all newer coverage and the new-patient cache records the later `through` date. The saved sheet still reads figures only through its reporting date | Implemented · Controlled-tested |
| Projected production added scheduled work to completed production through today only | Ledger months are now fetched and stored whole (later-dated completed entries included); range reads still stop at their own end, so MTD and daily figures are unchanged. Projected = completed production across the whole month (same production + adjustments + write-off basis as MTD) + qualifying scheduled work, as in the original. Without the ledger, the month-to-date figure is the best available and is used | Implemented · Controlled-tested |
| Morning production counted every procedure attached to an appointment | Only procedure statuses 1 (treatment planned) and 2 (complete) are read (`ProcStatus IN (1, 2)`) and counted, in appointment, provider and office totals and in the listed procedures | Implemented · Controlled-tested |
| An empty office plus an unreadable office skipped the morning email and alert | A scheduled send is skipped only when every selected office was read successfully and all are empty. Otherwise the PDF (with the unavailable-office page) and the technical alert are sent. Run now still always sends | Implemented · Controlled-tested |
| Payroll refresh jobs ignored their requested months | Freeze preparation and the post-period refresh both pass the period's months; the ledger worker forwards them, and those months are refreshed even when their normal cache interval has not expired (retained months only), alongside any months that are due anyway | Implemented · Controlled-tested |

Regression tests: next-day cutoff recovery keeps Dec 24's ledger and new-patient data while the saved Dec 23 sheet shows only Dec 23; whole-month projected production including a later-dated completed entry; a $100 treatment-planned plus $900 status-3 procedure counts as $100; a mixed empty/unreachable morning send produces the email, the unavailable page and the alert, while an all-read, all-empty selection is still skipped; payroll preparation queues and refreshes its month although that month was just fetched.

Note: ledger months stored before this change cover only through their fetch day; each is refetched whole at its next regular refresh.

## Stage 5A — remaining differences from the original project

| Requirement | Implementation | Implemented | Controlled-tested | Browser-tested | Live-tested |
|---|---|---|---|---|---|
| **1. Original QR62314 report** | | | | | |
| Original SQL restored byte-for-byte (20,017 bytes, comments included) from the supplied gzip/base64 payload; SHA-256 `cd2fca31…21c3bf` verified before writing; stored as an immutable asset (`.gitattributes`: no line-ending conversion) | `src/server/reports/sql/qr62314.sql` | Yes | Yes (size, checksum, byte-identical bundle) | n/a | No |
| Dedicated trusted-report path: the guard re-hashes the exact SQL text and accepts only the registered checksum; caller SQL is never accepted there; the generic single-SELECT guard is unchanged and still rejects the script; a modified asset is refused | `TRUSTED_REPORTS`, `assertReadOnlyRequest(…, trusted)`, `OdClient.trustedReport`, `qr62314Sql` | Yes | Yes | n/a | No |
| Runs through the existing server-side client; 100-row paging | `runQr62314` | Yes | Yes | n/a | No |
| Executable SQL followed: paysplit `SplitAmt` by `DatePay`; every `claimpayment.CheckAmt` by `CheckDate` (no IsPartial filter); first-completed-procedure new patients with the script's exact D9986/D9987 handling. Application keeps its first-completed-appointment definition; the difference is reported with an explanatory note | asset + `compareFigures` | Yes | Yes | n/a | No |
| Output parsing: Current/MTD/YTD totals, formatted numbers, percent strings, base64 printable cells; provider columns discovered from the header row (repeated unnamed columns mapped by header text, independent of key names/order); provider Daily/MTD/YTD production and Daily/MTD counts for D0120, D0140, D0150, ZCA031–ZCA034 preserved in the run record | `parseQr62314`, `toBaseline` | Yes | Yes | n/a | No |
| Comparison: financial differences > 0.005, any patient-count difference; a figure missing on either side is "unavailable", never a match; provider production matched by provider abbreviation via the non-hidden provider directory. Provider code counts are kept but not compared (no application equivalent) | `compareFigures` | Yes | Yes | n/a | No |
| Timeouts retried up to three times, 30 s apart; failure records the office as "could not run" (run flagged, alert sent), never "matched" | `runQr62314`, `runDataCheck` | Yes | Yes | No | No |
| Rewritten-baseline execution removed; "original SQL unavailable" label removed; data-check panel shows "vs QR62314" and lists offices whose report could not run | `checks.ts`, `stage4.tsx` | Yes | Yes (logic) | No | n/a |
| **2. Prior-year coverage** | | | | | |
| 14 comparison months `shiftMonths(currentPracticeMonth, 1 − i − 12)`, i = 0..13; seven-day freshness, six-hour check interval, manual overrides and immutable saved sheets unchanged; opening a page makes no Open Dental request (background upkeep only) | `priorMonthsNeeded`, `duePriorMonths` | Yes | Yes | n/a | No |
| **3. Morning schedule** | | | | | |
| Gross and net production per appointment, operatory and office | `buildSchedule` (`gross`, `opTotals`, `officeGross`) | Yes | Yes | n/a | No |
| Column header: operatory name + net production (gross shown when different); colour from the operatory's assigned hygienist (hygiene chairs) or dentist, then the column's appointment colour, then neutral. Operatories now read with IsHygiene, ProvDentist, ProvHygienist | `headerColor`, `S4_SQL.operatories` | Yes | Yes | No (PDF text checked, not visually re-inspected) | No |
| Provider totals: whole appointment to ProvHyg when IsHygiene and ProvHyg > 0, otherwise ProvNum; not split by procedure provider | `buildSchedule` | Yes | Yes | n/a | No |
| Gross shown in page header, column headers and appointment bodies when different from net; actual read time on each page and in the email | `renderMorningPdf`, `composeMorning` | Yes | Yes | No | No |
| Broad blockout = no chairs listed or ≥ max(3, ceil(visible operatories / 2)) chairs: drawn across used columns, never creating empty columns | `buildSchedule`, `layoutSchedule` | Yes | Yes | No | No |
| Kept: source operatory order, overlap lanes, five-minute Pattern units, first name + last initial, statuses 1/2/4, procedure statuses 1/2, unavailable-office pages, skip only when every selected office was read and empty | unchanged | Yes | Yes (existing tests retained) | No | No |
| `[INCOMPLETE]` at the start of the subject when an office fails; plain-language explanation in the email; technical details only to DATA_ALERT_EMAILS | `composeMorning` | Yes | Yes | n/a | No |
| **4. Patients dashboard** | | | | | |
| Assigned providers = distinct primary-provider labels on patients, including "Unassigned"; directory count kept separately as "Active providers" | `buildOfficeReport` | Yes | Yes | No | No |
| Counts and chart for nonempty Email, WirelessPhone and HmPhone ("Contact details on file"); existing contactability chart kept | `buildOfficeReport`, `PatientsTab` | Yes | Yes | No | No |
| Cached report format version bumped 2 → 3 (stored views rebuild) | `REPORT_FORMAT_VERSION` | Yes | Yes | n/a | n/a |

Stage 5A tests: `src/server/reports/__tests__/qr62314.test.ts` (10: exact bytes/checksum, executable-SQL facts, modified-asset refusal, trusted vs generic guard, cell parsing, header-discovered provider columns with renamed keys, unavailable vs empty, exact text sent, 3×30 s timeout retries, no retry on refusal); `src/server/stage4/__tests__/stage5a.test.ts` (8: 14-month coverage and cadences, operatory read, gross/net per appointment/operatory/office, appointment-based provider attribution, header colours, broad blockouts, PDF gross/net/read time, patient measures and format version). Updated: the reconciliation integration test now runs the trusted QR62314 path against a test emulation of its SQL (`qrEmulator.ts`) and checks "could not run" after four timeouts; the mixed empty/unreachable morning test checks the `[INCOMPLETE]` subject and plain-language body. The flaky final assertion in the Stage 3 malformed-ledger test now selects the affected month explicitly (it read an unordered first row).

## Stage 5B — Microsoft 365 connections and email storage

No Microsoft credentials have been supplied, so nothing here is **Live-tested**; no browser is available, so nothing is **Browser-tested**. All Microsoft behaviour was exercised against a simulated identity platform and Graph (`src/server/ms/__tests__/fakeMicrosoft.ts`: RS256-signed ID tokens from a local key, PKCE enforcement, refresh-token rotation and revocation, admin-consent tenants, paged directory).

| Requirement | Implementation | Implemented | Controlled-tested | Browser-tested | Live-tested |
|---|---|---|---|---|---|
| **Configuration** | | | | | |
| PUBLIC_URL, MS_CLIENT_ID, MS_CLIENT_SECRET, MS_TENANT_ID, MS_LINK_AUTHORITY (organizations default, common allowed), EMAIL_ADMINS, MAIL_POLL_SECONDS=60, MAIL_BACKFILL_DAYS=30, DIRECTORY_REFRESH_HOURS=6; MS_LOGIN_URL / MS_GRAPH_URL test overrides ignored in production; server-only; manifest + `.env.example`; Settings shows set/unset only | `src/lib/msSettings.ts`, `validateConfig`, `CONFIG_MANIFEST` | Yes | Yes | No | n/a |
| Without credentials the app works normally and Microsoft 365 says "Not configured" with the missing variables; dependent actions disabled with the reason | `parseMsSettings`, `msStatus`, `MicrosoftPanel` | Yes | Yes | No | n/a |
| **Storage** (separate from dental tables; migration `0006`) | | | | | |
| Organization connection, approval links (token hash only), OAuth flows, directory people, mailboxes, private encrypted refresh tokens, messages, chat sessions, read audit, job status, connection activity, patient index; keys, partial unique indexes, cascades | `src/server/db/emailSchema.ts` | Yes | Yes | n/a | n/a |
| Tokens server-side only: refresh tokens AES-256-GCM encrypted (key derived from MS_CLIENT_SECRET); PKCE verifiers encrypted; never returned by the API or written to logs/activity | `src/server/ms/crypto.ts`, `service.ts` | Yes | Yes | n/a | No |
| Multi-step writes are single statements or one batch transaction (mailbox + token upsert, org switch, directory replace, disconnect) | `service.ts` | Yes | Yes | n/a | n/a |
| **Personal mailbox** | | | | | |
| "Connect my mailbox" for any signed-in user; authorization code + PKCE S256 + OIDC nonce; scopes `openid profile email offline_access User.Read Mail.Read`; authority organizations/common/pinned tenant; redirect PUBLIC_URL/microsoft/approved | `startPersonal`, `personalAuthorizeUrl` | Yes | Yes | No | No |
| ID token validated (tenant keys, issuer, audience, nonce, expiry), `/me` must match the token's account; mailbox owned by the app user who started the flow, who must still be the signed-in user at return | `verifyIdToken`, `finishPersonal` | Yes | Yes | No | No |
| Rotated refresh tokens persisted atomically (version compare); revoked/invalid authorization → "Reconnect required", no repeated attempts until reconnected; owner disconnect | `delegatedAccessToken`, `disconnectPersonal` | Yes | Yes | No | No |
| No established Microsoft authentication library is installed (MSAL not available; dependencies cannot be added here): the protocol uses `jose` for token verification and direct endpoint calls | `identity.ts` | Yes | Yes | n/a | No |
| **Organization / shared mailboxes** | | | | | |
| EMAIL_ADMINS only (plus the platform viewer and access checks) connect/disconnect the organization, create organization links, search the directory, add/remove/check shared mailboxes | `requireAdmin` in `service.ts`; `guard` in `apiMs.ts` | Yes | Yes | No | No |
| Admin consent with `https://graph.microsoft.com/.default` (User.ReadBasic.All, Mail.Read application permissions); returned tenant validated with an app-only token and `/organization`, never trusted from the URL | `startOrgConsent`, `finishOrg` | Yes | Yes | No | No |
| Directory read in the background (ops tick, every DIRECTORY_REFRESH_HOURS, paged, replaced in one transaction); mailboxes chosen by stored directory ID with address/name resolved server-side | `refreshDirectory`, `msTick`, `addOrgMailbox` | Yes | Yes | No | No |
| MS_TENANT_ID pins the tenant: authority, wrong-tenant accounts/consents refused, organization switching disabled | `verifyIdToken`, `finishOrg`, `msStatus` | Yes | Yes | No | No |
| **Approval links** | | | | | |
| Two purposes, seven days, one use: organization consent (administrators) and delegated approval (any signed-in user; requests only the named delegated scopes with admin consent prompt, connects no mailbox, keeps no token) | `createInvitation`, `startFromInvitation`, `finishDelegatedApproval` | Yes | Yes | No | No |
| Public landing `/microsoft/connect/<token>` explains the request; explicit "Continue" starts a 15-minute browser-bound flow (HttpOnly, SameSite=Lax, path-scoped cookie, Secure in production/https) | `handleMsConnectPage`, `pages.ts` | Yes | Yes (logic, cookie flags) | No | No |
| `/microsoft/approved` accepts only a matching, unexpired, single-use flow from the starting browser, consumed transactionally; clear messages for denial, expired link/flow, wrong browser, replay, wrong tenant, wrong app user, consent required and sign-in errors, without secrets | `completeCallback`, `handleMsApproved` | Yes | Yes | No | No |
| Root sign-in guard kept; only the two public Microsoft pages are excluded | `__root.tsx` | Yes | Yes | No | n/a |
| **Visibility** | | | | | |
| Shared mailboxes (active, connected tenant) visible to signed-in users; personal messages only to their owner; administrators see personal status metadata and can disconnect, never read; applied in list, count, search and lookup (audited) through one rule, ready for chat context and assistant tools | `visibleMailboxSql`, `listMessages`, `countMessages`, `searchMessages`, `getMessage` | Yes | Yes | n/a | No |
| Durable identity: reconnect reuses the owner's mailbox row; another app user connecting the same account gets a new row; a personal mailbox is never converted to an organization mailbox | partial unique indexes, upserts | Yes | Yes | n/a | No |
| **Settings** | | | | | |
| Microsoft 365 card: connect/status/check/disconnect my mailbox, delegated approval link + copy, organization status/connect/disconnect, organization approval link + copy, directory search, add/remove shared mailboxes, Check now, background jobs, recent activity, administrator personal-mailbox status list; controls follow server-resolved capability | `src/components/tm/microsoft.tsx` | Yes | Server side only | No | No |
| Not built in 5B (by instruction): inbox synchronization (MAIL_POLL_SECONDS / MAIL_BACKFILL_DAYS are configured and shown but unused), chat, patient indexing | — | No | — | — | — |

Stage 5B tests: `src/server/ms/__tests__/ms.test.ts` (10: settings/defaults/overrides, token encryption, personal PKCE/OIDC connect and replay, wrong browser/expiry/wrong user/denial/consent-required/bad signature, rotation and revocation pause and reconnect, organization consent with forged-tenant rejection, directory paging and administrator-only actions, private-mailbox isolation and durable identity, approval links (delegated connects nothing; organization link single completion; seven-day expiry), tenant pinning, not configured); `src/services/__tests__/guardsMs.test.ts` (4: guards, public pages, cookie flags, no token logging).

Known limitations (5B): the refresh-token key is derived from MS_CLIENT_SECRET, so rotating that secret makes every personal mailbox "Reconnect required"; disconnecting the organization stops use in the app but the approval itself must be withdrawn in Microsoft Entra; the connect/disconnect UI was compiled but not viewed in a browser; nothing has been tried against a real Microsoft tenant.

## Stage 5C — Inbox synchronization and the Email page

Nothing is **Live-tested** (no Microsoft credentials) and nothing is **Browser-tested** (no browser in this sandbox). Sync behaviour was exercised against the simulated Graph, extended with Inbox delta paging, delta/skip tokens, `@removed` entries, drafts, injected 410/429/500/403 responses and mid-job mailbox removal.

| Requirement | Implementation | Implemented | Controlled-tested | Browser-tested | Live-tested |
|---|---|---|---|---|---|
| **Read policy** | | | | | |
| One gateway: mailbox resolved from Postgres (active; personal with owner; organization only while its tenant is connected and matches MS_TENANT_ID); path built server-side (`/me` delegated, `/users/<stored directory id>` application); that mailbox's own authorization; disabled/removed refused before any request | `openMailbox` in `src/server/ms/mail.ts` | Yes | Yes | n/a | No |
| GET only; continuation links must be on the configured Graph origin and path and address this mailbox's Inbox delta (`/me` or the stored user ID; `inbox` or the folder ID Graph substitutes); foreign links refused without a request | `mailRead`, `validContinuation` | Yes | Yes | n/a | No |
| Every request audited: mailbox, operation, time, status, returned count | `ms_read_audit` (`status`, `item_count` added in migration `0007`) | Yes | Yes | n/a | No |
| No send/move/mark/modify/delete anywhere; OAuth token exchanges stay in `identity.ts` | `mail.ts`; guard test | Yes | Yes | n/a | n/a |
| **Background sync** | | | | | |
| Durable `jobs` rows (kinds `mail`, `msdir`): leases with per-page heartbeat, dedupe = one active job per mailbox, restart recovery, coalesced Check now | `mailTick`, `queueMailboxCheck`, `requestMailboxCheck` | Yes | Yes | n/a | No |
| Polls due mailboxes every MAIL_POLL_SECONDS; directory every DIRECTORY_REFRESH_HOURS; lane starts at boot (independent of Open Dental sync), runs without anyone signed in, and also wakes on the authenticated `/api/cron/tick` | `mailLaneTick`, `startBackground`, `tick` in `runtime.ts` | Yes | Yes (lane function; timers not unit-tested) | n/a | No |
| Page loads read stored data only; Check now queues work (HTTP 202) | `src/server/ms/email.ts`, `handleMsAction` | Yes | Yes (zero Graph requests asserted) | No | n/a |
| Initial Inbox delta from MAIL_BACKFILL_DAYS (`receivedDateTime ge`), requested fields, `odata.maxpagesize=50`, text bodies, ImmutableId | `initialDeltaUrl`, `PREFER` | Yes | Yes | n/a | No |
| Follow nextLink to deltaLink; each page's messages and continuation stored in one transaction; ≤100 pages per round, then visible "incomplete" and continued later; complete only when a delta link is reached; failures leave the import "incomplete", never "complete" | `syncMailbox` | Yes | Yes | n/a | No |
| Drafts and `@removed` ignored; duplicates deduplicated per mailbox; stored copies kept when Microsoft moves/removes mail; the same message in two mailboxes is two per-mailbox rows, each with its own visibility | `ON CONFLICT (mailbox_id, graph_id) DO NOTHING` | Yes | Yes | n/a | No |
| 410 resets the delta position and re-imports (deduplicated); 429/503/504 honor Retry-After (≤10 s retried, longer defers the job and the mailbox until then); bounded retries for transient errors | `mailRead`, `syncMailbox`, `dueMailboxes` | Yes | Yes | n/a | No |
| Permanent delegated failure → mailbox "Reconnect required", no further requests; one failing mailbox never stops the others; logs contain no bodies, tokens, URLs or authorization headers | `syncMailbox`, `mailTick`, `mailLaneTick` | Yes | Yes | n/a | No |
| **Normalization** | | | | | |
| Headers (message/conversation IDs), sender, To/Cc, subject, plain text body, categories, attachment flag, safe Outlook link (https Outlook hosts only), timestamps, mailbox identity | `normalizeGraphMessage`, `safeWebLink` | Yes | Yes | n/a | No |
| HTML → text without rendering or fetching (scripts/styles/comments removed, entities decoded, lists/paragraphs kept) | `htmlToText` | Yes | Yes | n/a | n/a |
| Newest message vs quoted history: "On … wrote:", "Original Message", Outlook From/Sent/To/Subject (with or without separator), `>` quoted runs | `splitQuoted` | Yes | Yes | n/a | n/a |
| Attachments: presence only; no download, text or analysis | — | Yes | Yes | n/a | n/a |
| **Email page** | | | | | |
| Header Email link enabled; desktop: inbox, reader, assistant panel; narrow screens: Inbox / Email / Agent tabs | `src/routes/_protected/email.tsx`, `src/components/tm/email.tsx` | Yes | No (compiles) | No | n/a |
| Inbox: all or one visible mailbox; every search word must match subject, body or sender; ~250 ms debounce; newest first, ≤200 rows plus total; sender, subject, local time, attachment marker, preview; 20 s polling while visible; first-import progress, oldest successful check, failed mailbox names; empty/loading/error states | `InboxList`, `listEmails`, `emailState` | Yes | Server side | No | n/a |
| Reader: sender, To, Cc, subject, local time, attachment flag, newest text, expandable quoted history, safe "Open in Outlook"; 404 with no metadata for missing or private messages; suggested questions pass the open email to the assistant panel (assistant itself is Stage 5D) | `Reader`, `getEmail`, `handleEmailDetail` | Yes | Server side | No | n/a |
| APIs: `GET /api/email/state`, `GET /api/email/emails?mailbox=&q=`, `GET /api/email/emails/<id>`; Stage 5B routes kept | `src/services/apiMs.ts` | Yes | Yes | n/a | n/a |
| Not built (by instruction): the email assistant (Stage 5D) | — | No | — | — | — |

Stage 5C tests: `src/server/ms/__tests__/mail.test.ts` (14: HTML→text, quoted-history splitting, Graph mapping/drafts/@removed/safe links, directory job, multi-page delta with restart and bounded round, incremental/duplicate/@removed retention, 410 reset, Retry-After short and long, partial import and failing-mailbox isolation, coalesced Check now permissions, visibility on state/list/search/count/detail with zero Graph requests, foreign continuation and mid-job removal refusals, revoked authorization, not configured); `src/services/__tests__/guardsMs.test.ts` (+3: stored-data-only email handlers and 404, GET-only gateway without logging, Check now queues).

Known limitations (5C): stored bodies are capped at 500,000 characters; quoted-history detection is heuristic (unusual reply formats stay in the newest text); the 15-second mail lane timer and boot start were not exercised end-to-end here; no real tenant has been synchronized; the Email page was not viewed in a browser.

## Stage 5D — Email assistant

Nothing is **Live-tested**: no AIS_ANTHROPIC_API_KEY has been supplied, and the Anthropic SDK is **listed in package.json but not installed** in this sandbox (packages cannot be installed here; the lockfile is updated by the next install). Until it is installed and a key is set, only the assistant reports "unavailable". Nothing is **Browser-tested** (no browser). Chat behaviour was exercised with a simulated streaming model.

| Requirement | Implementation | Implemented | Controlled-tested | Browser-tested | Live-tested |
|---|---|---|---|---|---|
| **Model and secrets** | | | | | |
| Server-only AIS_ANTHROPIC_API_KEY (redacted), EMAIL_MODEL (default `claude-opus-5-5`), EMAIL_CHAT_EFFORT=medium; manifest + `.env.example` | `src/lib/assistantSettings.ts` | Yes | Yes | n/a | No |
| Anthropic streaming SDK (`messages.stream`), loaded only if installed; configured model confirmed with `models.retrieve` before use (cached); no other provider/model substituted, no invented responses; missing SDK/key/model → only the assistant is unavailable | `src/server/assistant/model.ts` | Yes | Partly (unavailable paths; the SDK call itself is untested here) | No | No |
| Generic public provider errors; logs carry only error class/status | `model.ts`, `chat.ts` | Yes | Yes | n/a | No |
| **Patient index** | | | | | |
| `od_patient_index` keyed by office + PatNum: full name, preferred name, lowercased email, digit-only mobile/home/work phones, birth date, status; indexed (migration `0008`) | `schema.ts` | Yes | Yes | n/a | n/a |
| Rebuilt atomically per office after each publication, at boot and on five-minute upkeep when the live generation changed; reads never start a dental pull | `patientIndex.ts`, `store.publish`, `startBackground` | Yes | Yes (publish + upkeep; timers not unit-tested) | n/a | No |
| **Tools (exactly five, read-only)** | | | | | |
| Strict server-side validation (allowed fields, types, ranges, office slugs); viewer from platform authentication only | `src/server/assistant/tools.ts` | Yes | Yes | n/a | No |
| search_emails (≤50, default 20, every word, newest first, total + compact previews), get_email (20,000 / 6,000 caps with explicit truncation, no raw payload), email_stats (sender/domain/day in practice timezone); visibility enforced on each call; YYYY-MM-DD whole local days, ISO instants with exclusive until; DST-safe | `tools.ts` | Yes | Yes | n/a | No |
| find_patients: exact email, last 7–10 phone digits, up to four name words; ≤20 plus "more"; method, office name/slug, patient number; name match flagged as not proof | `tools.ts` | Yes | Yes | n/a | No |
| patient_record: only that office's published generation, sync time and completeness label; fixed allowlist and limits (8/6 appointments, 12/10 procedures, 4 plans, 10 claims, 6 payments, 4 enabled recalls, 5 communications); deleted procedures excluded; clipped notes; no SSN, street address, raw objects, license numbers or credentials; no balances | `tools.ts` | Yes | Yes | n/a | No |
| **Behaviour and policy** | | | | | |
| Instruction/policy stored server-side (references, evidence, coverage/freshness, patient matching, minimal details, drafts and next steps, no sending or Open Dental changes, untrusted content, categories/priorities/human review/draft guidance; no autonomous pipeline) | `src/server/assistant/policy.ts` | Yes | Yes (content) | n/a | No |
| **Chat** | | | | | |
| `POST /api/email/chat` streams session, status, text, notice, done and error events; practice-local time and the authorized open email (identity only) attached to each turn | `handleChat`, `runChatTurn` | Yes | Yes | No | No |
| Owner-bound sessions; another user's session refused; one turn at a time (lease); ≤10 model steps with a tool-free last step; malformed input retried at most twice; ordinary tool errors returned clearly | `chat.ts` | Yes | Yes | n/a | No |
| Visibility rechecked on every tool call and before reusing saved context (turns relying on now-inaccessible email are withheld) | `usableTurns` | Yes | Yes | n/a | No |
| Completed turns persisted in one UPDATE; failed or cancelled turns leave no exchange; cancellation; usage/context accounting; long-chat notice near 200,000 tokens | `chat.ts` | Yes | Yes | n/a | No |
| Agent panel: streaming answer, Stop, removable open-email chip, New chat, explicit Resume of the user's saved chats (a reload starts a new chat), #12 references open that email through the authorized API | `src/components/tm/assistant.tsx` | Yes | No (compiles) | No | n/a |
| No email or dental writes by the assistant | tools/chat | Yes | Yes | n/a | n/a |

Stage 5D tests: `src/server/assistant/__tests__/assistant.test.ts` (13: settings/defaults/unavailable, five tools + policy content, DST local-day bounds, patient index rebuild/upkeep, find_patients methods/scope/ambiguity, patient_record collision/allowlist/limits, email tools visibility/caps/stats, streamed tool-using turn and session ownership, 10-step limit, malformed-input bound and ordinary errors, cancellation/busy/provider errors/unavailable, inaccessible open email and withheld context, long-chat notice and no writes); `src/services/__tests__/guardsMs.test.ts` (+1: assistant guards and read-only tools).

Known limitations (5D): the real Anthropic call path, `output_config.effort` handling and `claude-opus-5-5` availability are unverified until the SDK is installed and a key is set; phone matching compares trailing digits, so different numbers sharing the last 7 digits can both match (as in the original); the panel was not viewed in a browser.

### Stage 4 tests (controlled)

`src/server/stage4/__tests__/snapshot.test.ts` (16), `ops.test.ts` (13), `delivery.test.ts` (17), `src/services/__tests__/guards4.test.ts` (3): working days and DST; prior-year overrides; totals/averages/projections and zero denominators; sorting and CSV; one-page PDF content; first-completed-appointment counts; scheduled-production discounts, units, estimates and preference; prior-year production; stored-data-only reads; cutoff preparation, retry window, regular-read fallback, saved stability, live override, delayed capture after restart, reclaimed abandoned job; payroll boundaries, freeze wait/stale offices, unique concurrent freezes, ineligible/late captures, missed freezes, comparisons, calendar changes; morning layout, lanes, blockouts, fallback columns, privacy, retry and skip rules; recipients, cadence, retries and duplicate-send prevention; missed-schedule recovery; SnapShot `[DATA INCOMPLETE]` delivery; payroll delivered once per frozen period; reconciliation findings; copy-check classification; overlapping-run prevention.

### Visual review

Representative PDFs were rendered to `docs/samples/daily-snapshot-sample.pdf` and `docs/samples/morning-schedule-sample.pdf` (synthetic data) and inspected as rendered pages: the SnapShot fits one landscape page with the incomplete banner, all 13 reference offices, totals and summary rows; the morning schedule shows the time grid, lanes, lunch across columns only, an operatory-specific meeting blockout, a fallback column and an unavailable-office page. Web screens (Overview card, Payroll page, Settings panels, data-check panels) were **not** visually reviewed: no browser is available in this sandbox.

## Update 6 — Synchronization recovery, freshness, parallel offices, pacing and database readiness

Tested with simulated Open Dental responses and isolated Postgres schemas unless a row says otherwise.

| Requirement | Implementation | Tests |
|---|---|---|
| Ledger, AR, new-patient, prior-year and scheduled-production tasks run before the first snapshot; cached views still wait | `scheduleReportTasks`; `independentReport` feeds the Provider and Finance tabs, `/api/snapshot` (503 body) and payroll | `freshness.db.test.ts` |
| Rejected claims/payments filter: 400s are classified; the rejection is remembered (`od_filter_rejections`); records are read by unfiltered paging, or per patient where `PatNum` is required (before Open Dental 23.3.11). Incomplete recovery keeps the live snapshot | `badRequest.ts`, `filteredSweep` | `recovery.test.ts` |
| Wider payment roster (`SYNC_ROSTER_LOOKBACK_DAYS`) finds patients only; its own pull row and gap findings | `paymentRoster` | `recovery.test.ts` |
| Coverage and freshness are separate, in practice time; stale daily figures are unavailable, monthly ones partial, real zeros stay | `sourceFreshness`, `officeFinancials`, `officeRow`; new CSV "Notes" column | `freshness.db.test.ts` |
| `SYNC_OFFICE_CONCURRENCY` (4) full pulls and `SYNC_UPDATE_CONCURRENCY` (4) quick updates have separate places, enforced by the database claim, so updates never wait for full pulls; an update that needs a full pull is requeued as one; expired leases cannot be revived; publication needs the live lease | `queue.claim`, `od_publish_fenced`, `drain` | `concurrency.test.ts` |
| Pacing per customer key across lanes and processes; Retry-After; jittered backoff; only a hash of the key is stored | `pacing.ts`, `od_request_pace` | `pacing.test.ts` (fake clock), `concurrency.test.ts` |
| Database readiness: tables, columns, keys, functions, permissions and an `od_records` read are checked before any lane claims work. A problem pauses all lanes, shows one message with a `DB-…` reference, and resumes by itself | `readiness.ts`, `problem.ts`, `runtime.ts` | `readiness.test.ts` |
| Large snapshots are read in pages (the database's HTTP reply is limited to 64 MB) | `readRecords` | `readiness.test.ts`; read-only check on the app database |

**Incident, 28 Dec 2026.** Pulls failed with SQLSTATE 42P01 (`relation "od_request_pace" does not exist`): the pacing code was hot-reloaded into the running preview before migrations `0013` and `0014` were applied. They have since been applied to that database. The separate `od_records` failure was HTTP 507 (reply over 64 MB) on all-time ranges.

**Order of deployment.** Publishing applies migrations. In the preview, run `bun run db:migrate` before editing code that needs a new table. If code does run first, readiness pauses the workers instead of failing each office.

**Schedule.** After the first full pull, each office gets new data daily at `SYNC_DAILY_TIME` (02:00 practice time) and a full pull on Saturdays. A missed time is caught up; failures are retried after an hour. `SYNC_INTERVAL_MINUTES` and `SYNC_FULL_INTERVAL_HOURS` are no longer used.

**Continuing pulls.** An interrupted full rebuild continues where it stopped (`od_progress`, `SYNC_RESUME_HOURS`, default 48 h); an interruption does not use an attempt. Pull jobs use kind `pull`, so workers of earlier versions cannot take them.

**Limits.** The default is 1 s per request (all office keys were verified to have paid API permissions on 2026-12-28): about 17 min per 1,000 requests for each key. With ApiReadAll only it is 5 s, about 1.4 h per 1,000. When per-patient recovery is needed, hourly updates become full rebuilds. Raw-data tabs show their fetch time but do not blank days after it.

## Known limitations
- **Open Dental parameter names** (for example `dateStart`/`dateEnd`, `DateTStamp`, `SecDateTEdit`, `DateEntry`, `PatNum`, `PayNum`, `ClaimNum`) follow the Open Dental v1 documentation. They have only been exercised against the synthetic service, so live verification is pending. If a filter is refused, the app records it and recovers as described in Update 6.
- **Deleted appointments, claims and payments** are not detectable through modified-since filters. They disappear at the next full rebuild (every 24 h by default). Deleted procedures, adjustments and claim procedures are handled by replacing the affected patients' histories.
- **Scheduling** depends on the server process plus the optional external tick. With no external scheduler, pulls stop while the platform keeps the server idle, and resume at the next request or restart.
- **Incremental storage** copies the parent snapshot inside the database once a day, in batches of 20,000 rows. Publication stays atomic, but costs storage write time on large practices. Old generations are pruned (`SYNC_KEEP_GENERATIONS`).
- **Adjustment scan cost**: one adjustments request per census patient on every full rebuild (Open Dental requires PatNum). Large practices will see longer full rebuilds; concurrency stays at most 4 per office.
- **Stage 3 field names** (e.g. `payType`, `confirmed`, `docCategory`, `ItemOrder`, `UnearnedType`, claim/plan fields, the Aging report columns) and the ShortQuery SQL follow Open Dental documentation and are exercised only against synthetic data.
- **Raw-data reports** are bounded by what sync stores: procedure/claim histories cover the recent-activity roster, payments/splits the payment window, documents/notes/sheets a patient sample. Warnings say so; the ledger is the authoritative provider source once fetched.
- **Views load a generation's rows into server memory** for all-time ranges. Fine for typical practices; very large practices may need database-side aggregation later.
- **Visual review** of Stage 3 screens is still pending: no browser is available in this sandbox. Changed client modules compile in the dev server without import-protection errors.
- **Live verification** of all Stage 2 and Stage 3 work, including these fixes, is still pending (no credentials).
- **Screens** were not checked in a browser (no browser in this sandbox).
- **Stage 4 pending credentials**: Open Dental keys (all Stage 4 queries, including preference names `ReportPandIschedProdSubtractsWO` and `ApptModuleAdjustmentsInProd`, the `schedule`/`scheduleop`/`definition` blockout tables, `IsHiddenReport`, `IsPartial`, `WriteOffEstOverride`) are exercised only against the synthetic Postgres-backed service; MySQL-specific behaviour (e.g. column types returned by ShortQuery, base64 columns) is verified only with synthetic responses. SMTP credentials (`SMTP_*`) and `DATA_ALERT_EMAILS` are not set, so no real email has been sent; deliveries record “Email is not configured” until they are.
- **QR62314**: the original report now runs unchanged. Its output shape and the trusted path were exercised against a test emulation of its SQL on Postgres (MySQL is not available here); behaviour against a real Open Dental server — including whether its ShortQuery endpoint accepts this multi-statement script, and the exact names it gives the repeated unnamed columns — is unverified until credentials are supplied.
- **Copy check scope**: windows advertised by pulls only; deleted-payment splits, roster-scoped procedure/claim-procedure histories, and documents/notes/sheets are not claimed.
- **Artifact storage**: PDFs are stored as base64 in Postgres rather than platform object storage (not provisioned; sizes are small). Large-scale retention may later move to object storage.
- **Scheduling** of cutoffs, deliveries, freezes and checks depends on the server process (60 s operations tick) or the external `/api/cron/tick`. If the platform idles the server across a send time, sends and captures happen when it wakes, with the later time recorded.
- **Delivery after a crash mid-send**: a send left in “sending” for over 20 minutes is retried; if the original message had actually been accepted, a duplicate is possible in that narrow case.
- **Members/recipients**: the creator's email comes from the platform sign-in. In development open-access mode there is no account email, so schedules cannot be created there.

## Not built yet (later stages, not claimed)
Nothing further is planned in this replica. Remaining differences are listed in the final matrix above.

## Configuration you need to add (then restart)
See **Configuration and handover** above for the complete, current list (this short list is kept from Stage 4).
1. `OD_LOCATIONS`, plus `OD_LOC_<PREFIX>_DEVELOPER_KEY` and `OD_LOC_<PREFIX>_CUSTOMER_KEY` for each office (optional `_NAME`).
2. `ALLOWED_EMAIL_DOMAINS`.
3. Recommended: `SYNC_CRON_SECRET` (random, ≥ 24 characters), and an external scheduler calling `POST <app URL>/api/cron/tick` every 5–10 minutes with header `Authorization: Bearer <secret>`.
4. Optional tuning: every `OD_*` / `SYNC_*` value listed on the Settings page and in `.env.example` (defaults match the specification).
5. Stage 4 email: `SMTP_SERVER`, `SMTP_PORT` (587 STARTTLS or 465 TLS), `SMTP_USERNAME` (also the From address), `SMTP_PASSWORD`; and `DATA_ALERT_EMAILS` for operational alerts. Optional: the Stage 4 timing settings listed in `.env.example`.
