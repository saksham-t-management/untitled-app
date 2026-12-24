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
  delegated_approval: {
    title: "Approve personal mailbox connections",
    what: [
      "You are being asked, as a Microsoft 365 administrator for your organization, to approve these <b>delegated permissions</b> so people in your organization can connect <b>their own</b> mailbox to T Management:",
      "<ul><li><b>openid, profile, email</b> — sign the person in</li><li><b>offline_access</b> — keep their own connection working</li><li><b>https://graph.microsoft.com/User.Read</b> — read the signed-in person's own profile</li><li><b>https://graph.microsoft.com/Mail.Read</b> — read the signed-in person's own mail (read-only)</li></ul>",
      "<b>This approval connects no mailbox</b> and gives T Management no organization-wide or application access. It does not let T Management send mail or change anything. Each person still signs in and connects their own mailbox separately, and only they can see it.",
      "You do not need a T Management account to approve.",
    ],
  },
} as const;
