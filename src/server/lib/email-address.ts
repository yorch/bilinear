/**
 * The app's single email-format rule.
 *
 * Deliberately not RFC 5322 — that grammar is far wider than anything worth
 * matching, and reachability is proven by the address actually receiving
 * mail. This catches the common abuse and typo shapes (missing `@`, stray
 * whitespace, a bare domain with no dot, control characters, absurd length).
 *
 * It lives here because two entry points now write `users.email`: magic-link
 * login and organization invitations. They previously validated with
 * near-identical but *divergent* regexes — one excluded `.` from the first
 * domain label and capped length at 254, the other did neither — so the two
 * doors into the same column accepted different sets of addresses.
 */
const MAX_EMAIL_LENGTH = 254;
/**
 * Characters no part of an address may contain. Whitespace and `@` are the
 * shape check. The rest are the RFC 5322 "specials" that an address-list parser
 * (nodemailer's included) treats as structure: `,` and `;` separate recipients,
 * `<…>` wraps the real mailbox after a display name, `:` opens a group, `(…)`
 * is a comment, `"` and `\` quote, `[…]` is a domain literal. Accepting them
 * let `1,victim@corp.test`, `2;victim@corp.test` and `zz<victim@corp.test>` each
 * pass as a distinct address — its own sign-in rate-limit bucket and its own
 * junk `users` row — while the mail was delivered to the victim. Control
 * characters (CR/LF would splice headers) go the same way.
 */
const FORBIDDEN = String.raw`\s@,;:<>()[\]"\\\u0000-\u001f\u007f`;
const EMAIL_RE = new RegExp(`^[^${FORBIDDEN}]+@[^${FORBIDDEN}.]+\\.[^${FORBIDDEN}]+$`);

/** The form `users.email` is stored and looked up in: the column is case-sensitive. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: unknown): email is string {
  return (
    typeof email === 'string' &&
    email.length > 0 &&
    email.length <= MAX_EMAIL_LENGTH &&
    EMAIL_RE.test(email)
  );
}
