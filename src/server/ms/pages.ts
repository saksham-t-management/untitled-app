/** Minimal public pages for Microsoft approval links and the return page. */
export const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] as string,
  );

export function htmlPage(
  title: string,
  bodyHtml: string,
  status = 200,
  headers: Record<string, string> | Headers = {},
): Response {
  const h = new Headers(headers);
  h.set("content-type", "text/html; charset=utf-8");
  h.set("cache-control", "no-store");
  h.set("referrer-policy", "no-referrer");
  h.set("x-frame-options", "DENY");
  h.set(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
  );
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · T Management</title>
<style>body{font-family:"Google Sans Flex",system-ui,sans-serif;background:#f6f5f1;color:#1d1d1b;margin:0;padding:40px 16px}main{max-width:560px;margin:0 auto;background:#fff;border:1px solid #e1e0d9;border-radius:10px;padding:28px}h1{font-size:20px;margin:0 0 12px;color:#013066}p,li{font-size:14px;line-height:1.55}ul{padding-left:20px}.muted{color:#52514e;font-size:12px}button,a.btn{display:inline-block;background:#013066;color:#fff;border:0;border-radius:6px;padding:10px 16px;font-size:14px;cursor:pointer;text-decoration:none}</style>
</head><body><main><p class="muted">T Management</p><h1>${esc(title)}</h1>${bodyHtml}</main></body></html>`,
    { status, headers: h },
  );
}

export const INVITE_TEXT = {
  org_consent: {
    title: "Approve T Management for your organization",
    what: [
      "You are being asked, as a Microsoft 365 administrator, to grant the T Management application organization-wide <b>application permissions</b>:",
      "<ul><li><b>User.ReadBasic.All</b> — read basic profiles of people in your directory, so T Management administrators can choose shared mailboxes.</li><li><b>Mail.Read</b> — read mail in mailboxes that T Management administrators then choose.</li></ul>",
      "No mailbox is read until a T Management email administrator selects it. You can withdraw this approval at any time in Microsoft Entra (Enterprise applications).",
    ],
  },
  delegated_approval: {
    title: "Approve personal mailbox connections",
    what: [
      "You are being asked, as a Microsoft 365 administrator, to approve the following <b>delegated permissions</b> so people in your organization can connect <b>their own</b> mailbox to T Management:",
      "<ul><li>openid, profile, email, offline_access — sign-in and staying connected</li><li><b>User.Read</b> — read the signed-in person's own profile</li><li><b>Mail.Read</b> — read the signed-in person's own mail</li></ul>",
      "This approval does not connect any mailbox and grants no application (organization-wide) access. Each person still connects their own mailbox separately.",
    ],
  },
} as const;
