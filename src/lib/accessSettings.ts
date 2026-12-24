/**
 * Update 4: application-access settings. Pure parsing (no secrets).
 *
 * ACCOUNT_ADMINS — verified platform emails that decide access requests.
 *   Falls back to EMAIL_ADMINS only when ACCOUNT_ADMINS is absent/empty.
 * ACCESS_BOOTSTRAP_MEMBERS — an explicit, reviewed list of existing platform
 *   members who were legitimately approved before this update. Each entry
 *   must be a full address; domains and wildcards are refused so that a
 *   domain allowlist can never become an approval list.
 */
type Env = Record<string, string | undefined>;

export type AccessSettings = {
  accountAdmins: string[];
  adminsSource: "ACCOUNT_ADMINS" | "EMAIL_ADMINS" | "none";
  bootstrapMembers: string[];
  errors: string[];
  warnings: string[];
};

const ADDRESS = /^[^\s@,*]+@[^\s@,*]+\.[^\s@,*]+$/;

const listOf = (v: string | undefined) => [
  ...new Set(
    (v ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  ),
];

export function parseAccessSettings(env: Env): AccessSettings {
  const errors: string[] = [];
  const warnings: string[] = [];
  const own = listOf(env.ACCOUNT_ADMINS);
  const fallback = listOf(env.EMAIL_ADMINS);
  const adminsSource = own.length
    ? "ACCOUNT_ADMINS"
    : fallback.length
      ? "EMAIL_ADMINS"
      : "none";
  const rawAdmins = own.length ? own : fallback;
  const accountAdmins = rawAdmins.filter((a) => ADDRESS.test(a));
  for (const bad of rawAdmins.filter((a) => !ADDRESS.test(a)))
    errors.push(
      `${adminsSource}: "${bad}" is not a full email address and is ignored.`,
    );
  if (adminsSource === "none")
    warnings.push(
      "No account administrators (set ACCOUNT_ADMINS): access requests cannot be approved.",
    );
  const rawBoot = listOf(env.ACCESS_BOOTSTRAP_MEMBERS);
  const bootstrapMembers = rawBoot.filter((a) => ADDRESS.test(a));
  for (const bad of rawBoot.filter((a) => !ADDRESS.test(a)))
    errors.push(
      `ACCESS_BOOTSTRAP_MEMBERS: "${bad}" is not a full email address (domains and wildcards are not allowed) and is ignored.`,
    );
  return { accountAdmins, adminsSource, bootstrapMembers, errors, warnings };
}

export const isAccountAdmin = (s: AccessSettings, email: string | null) =>
  !!email && s.accountAdmins.includes(email.trim().toLowerCase());

export type AccessStatus = "pending" | "active" | "disabled" | "declined";

/** Text shown to someone whose application access is not active. */
export const ACCESS_MESSAGES: Record<
  Exclude<AccessStatus, "active">,
  string
> = {
  pending:
    "Your access request is waiting for an account administrator. You will be able to use T Management once it is approved.",
  declined:
    "Your access request was declined. Contact an account administrator if you believe this is a mistake.",
  disabled:
    "Your access to T Management has been disabled. Contact an account administrator if you need it restored.",
};
