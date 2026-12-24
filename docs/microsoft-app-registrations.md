# Microsoft app registrations — operations checklist

**Status: PENDING (manual).** None of the items below has been performed or verified
as part of the code updates. Nothing in this repository was changed in Microsoft Entra.
Tick an item only with independent evidence (screenshot, Entra audit log entry or
change ticket), and record who did it and when.

## Removing app code is not the same as revoking Microsoft grants

Update 1 removed the organization-wide mailbox feature **from T Management's code**:
the app no longer requests application tokens, reads other people's mailboxes or
refreshes a directory. That does **not** change anything in Microsoft. Any
*application* permissions (`Mail.Read`, `User.ReadBasic.All`) previously consented
in a customer tenant remain granted there until an administrator removes them.
Both steps below are needed:

1. Remove the permissions from the app registration (stops new consents asking for them).
2. Separately revoke existing application grants in each tenant where they were
   consented (Enterprise applications → T Management → Permissions, or remove the
   app role assignments). Step 1 does not do this.

## Production registration

- [ ] Published production registration uses **delegated permissions only**:
      `openid`, `profile`, `email`, `offline_access`, `User.Read`, `Mail.Read` (delegated).
- [ ] Obsolete **Application** `Mail.Read` and **Application** `User.ReadBasic.All`
      removed from the registration's API permissions.
- [ ] Existing application grants revoked in every tenant where they were consented
      (separate from the previous item; record each tenant).
- [ ] Web redirect URI registered exactly as `PUBLIC_URL/microsoft/approved`
      (for example `https://tm.example.com/microsoft/approved`); the app uses this
      single redirect for personal connections and approval links. No wildcard or
      localhost URIs in production.
- [ ] A **separate, named production credential for each server** (description
      names the server). Expiry recorded in the operations calendar; the updated
      source recommends a six-month client secret, or a certificate instead.
- [ ] Two named registration owners assigned (record names).
- [ ] Configured customer tenant verified: `MS_CUSTOMER_TENANT_ID` matches the
      customer's tenant ID, and delegated admin consent has been granted there
      (Enterprise applications → Permissions shows only the delegated scopes above).

## Development registration

- [ ] Separate **single-tenant** development registration in a non-production tenant.
- [ ] Non-production credentials only; production secrets never used in development.

## Credential rotation order

- [ ] Before rotating `MS_CLIENT_SECRET`, confirm the token-storage upgrade (Update 2)
      is deployed and `MS_TOKEN_ENCRYPTION_KEY` is set and stable on each server.
      Since Update 2 the stored sign-ins are encrypted with that key, independent of
      the client secret. Sign-ins saved before the upgrade need the former secret in
      `MS_TOKEN_LEGACY_CLIENT_SECRETS` until they have been re-encrypted.
- [ ] To rotate the storage key itself, put the old key in
      `MS_TOKEN_ENCRYPTION_KEYS_PREVIOUS`, set the new `MS_TOKEN_ENCRYPTION_KEY`,
      restart, and remove the old key only after stored sign-ins are re-encrypted.

## Related configuration (values are never shown in the app; Settings shows set/unset only)

| Variable | Purpose |
|---|---|
| `MS_CLIENT_ID` | Application (client) ID |
| `MS_CLIENT_SECRET` | Client secret (per-server credential) |
| `MS_CUSTOMER_TENANT_ID` | Customer tenant; required for delegated approval links |
| `MS_LINK_AUTHORITY` | `organizations` (default) or `common` |
| `PUBLIC_URL` | Base for redirect URIs |
| `MS_TOKEN_ENCRYPTION_KEY` | Storage key for sign-ins, if not platform-managed |
| `EMAIL_ADMINS` / `ACCOUNT_ADMINS` | Email administration / account approval (neither can read others' mail) |
| `MAIL_POLL_SECONDS` / `MAIL_BACKFILL_DAYS` | Mailbox sync cadence and initial window |
| `MS_TENANT_ID` | **Obsolete** for the removed organization feature (only restricts personal sign-in if set) |
| `DIRECTORY_REFRESH_HOURS` | **Obsolete**; ignored |
