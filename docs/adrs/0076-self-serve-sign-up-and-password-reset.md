# ADR-0076 — self-serve sign-up and password reset, off unless turned on

**Status:** Accepted · 2026-12-25 · migration 097 · follows ADR-0072 (audited) and ADR-0073 (a reset
leaves two-step sign-in on)

## Context

Every account on the farm is made by somebody else: an org admin adds a person with a password they
choose, or an operator runs `create-user` on the box. A person who forgets their password has to ask
an admin to set a new one. After D127, an admin can only reset passwords for people whose only org is
theirs, so somebody in two orgs has nobody to ask. Nobody can try the product without being given an
account. Both need the farm to reach a person who is not signed in, and the farm cannot send mail.

## Decision

**1. A pluggable mailer, off unless configured.**
- `Mailer` is an interface with one method, `send({ to, subject, text })`.
- The farm builds an SMTP mailer on `node:net` and `node:tls`, with no dependency, from three settings:
  - `SMTP_URL`: `smtps://user:pass@host:465`, or `smtp://…:587`, which must upgrade with STARTTLS
    before the password is sent;
  - `MAIL_FROM`;
  - `MFARM_PUBLIC_URL`, the https base used in links.
- `?starttls=off` is refused in production.
- An HTTP provider is one more class implementing the same interface. Tests inject a fake.
- Without mail, every route that would send one answers 404, and the console hides its link.
- The SMTP URL carries a password, so it is never on `Config` and never echoed in a config error.

**2. Links carry one-time tokens, in the fragment.**
- A token is 32 random bytes. Only its SHA-256 is stored, in `account_tokens`, which is deny-all to
  the tenant pool.
- The link is `${MFARM_PUBLIC_URL}/#reset=…` (or `#verify=`, `#invite=`). A browser never sends a
  fragment to a server, so tokens stay out of access logs, proxies and the Referer.
- The console reads the token and removes it from the address bar and history at once.
- Spending a token is one `UPDATE … WHERE used_at IS NULL AND expires_at > now() RETURNING`, so two
  requests cannot both use it.

**3. Password reset.**
- `POST /v1/auth/password/forgot { email }` always answers 202, with the same body whether or not the
  address has an account.
- A link (30 minutes) is mailed only if:
  - the account exists;
  - it is not a fleet operator's (theirs is reset on the box, with `create-user`);
  - the address has had fewer than three mails this hour.
- `POST /v1/auth/password/reset { token, password }` then:
  - sets the password;
  - bumps `credential_epoch`, so every session ends;
  - spends every other reset link for the person;
  - counts the address as confirmed.
- Two-step sign-in is untouched: the next sign-in still asks for the code.

**4. Sign-up: `MFARM_SIGNUP=off|invite|open`, default `off`.** `POST /v1/auth/signup { email,
password, orgName, invite? }` creates a person and an org they own, with a starter quota: one device
at a time and no AI budget, until an operator raises them.
- **`open`**:
  - The new account's address is unconfirmed (`users.email_verified_at` is NULL). It cannot sign in
    until the link mailed to it (24 hours) comes back through `POST /v1/auth/verify`.
  - A right password for an unconfirmed account is refused with 403 `email_unverified`, and the link
    is sent again (within the hourly limit).
  - An address that already has an account gets the same 202 and the same body. Its inbox gets a
    notice, or a fresh link if it is still unconfirmed. Its password and orgs are untouched.
  - `open` refuses to start without mail.
- **`invite`**:
  - A fleet operator makes an invitation (`POST /v1/infra/signup-invites { email }`, 7 days). The
    link comes back to the operator and is also mailed when mail is on, so a farm with no mail can
    still invite.
  - Sign-up needs the invitation, for that exact address. It is spent only by a successful sign-up:
    a wrong address does not burn it.
  - The account is confirmed at once, because the invitation reached the address.
- **`off`**: the sign-up and verify routes answer 404.

**5. Existing accounts are confirmed.** The column's default (`now()`) backfills every existing row,
and also applies to every account an admin or operator makes. Only sign-up writes NULL.

**6. Limits.**
- Each of the five public routes has a per-IP budget of its own: five per ten minutes.
- Mail to one address is limited to three an hour, across every kind. The limit is counted in the
  database, so it holds across processes.
- Mail is sent after the response and is never awaited by it. A failure is logged with the subject
  and the server's reason, never the link.

**7. Audited (ADR-0072):** `password.reset_requested`, `password.reset`, `account.signed_up` (with
the mode and the inviting operator) and `account.email_verified`, in the person's orgs.

**8. The sign-in page draws a link only when it would work.** `GET /v1/auth/options` (public) says
`{ signup, passwordReset }`.
- "Forgot password?" appears only with mail.
- "Create an account" appears only when sign-up is `open`. An invitation's link opens the form itself.
- The landing page change is one hidden block under the form.

## Consequences

- Production stays as it was until the owner sets the variables. They are listed in the RUNBOOK.
- An unconfirmed account holds its address until someone uses "Forgot password?" on it, which
  confirms the address and sets the password. Unconfirmed accounts are not swept yet.
- A starter org can sign in and upload, but can lease only one device at a time and runs no AI until
  an operator raises its quota.
- The mailer has no queue. A mail that fails is not retried; the person asks again.

## Rejected

- **A token in the query string or path.** It would be written to access logs and sent as a
  Referer.
- **Signing in straight after an open sign-up.** It would let anyone use an address they do not
  hold, and the farm's devices, until someone noticed.
- **An npm mail library.** SMTP with STARTTLS and AUTH PLAIN is a few dozen lines on `node:tls`, and a
  dependency on the sign-in path is a supply-chain risk.
- **A 409 for "address already has an account" in open mode.** It would tell anyone which addresses
  have accounts.
- **Reset by mail for fleet operators.** An inbox would become a way into the whole fleet. Their reset
  stays on the box.
