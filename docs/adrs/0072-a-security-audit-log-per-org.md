# ADR-0072 — a security audit log, per org, append-only

**Status:** Accepted · 2026-12-25 · migration 095 · follows D127 (an org admin could set another org's
passwords) and #355 (D128)

## Context

The farm kept an operations log for fleet operators (`infra_operations`, ADR-0038) and nothing for an
org. A person's sign-ins, who added or removed whom, who reset a password, which API keys were made and
revoked, and who released somebody else's session all happened without a record an org could read.
The 2026-12-25 evaluation named it a gap for any team buyer. D127 made the point directly: an account
takeover across orgs had been possible, and nothing would have shown that it happened.

## Decision

**1. One table, `security_events`, one row per event, under forced RLS.** It holds the org, the time,
a `kind` (`area.verb`), an outcome (`ok` or `refused`), the actor (user id and email, or an API key
prefix), the target (user id and email, or another identifier such as a key prefix, a session id or a
setting name), the IP and user agent of the request, and a small `detail` object. It never holds a
password, a key, a code or a digest. `ENABLE` and `FORCE ROW LEVEL SECURITY`, and one policy:
`org_id = current_org()` for reading and for inserting.

**2. Append-only, in three layers.** The tenant pool has `SELECT` and `INSERT`. It has no `UPDATE`,
`DELETE` or `TRUNCATE`; they are revoked explicitly, because 001's default privileges would grant
them. A trigger refuses `UPDATE` for everyone, the owner included. Only the owner pool deletes, for
retention and when an org is deleted (`ON DELETE CASCADE`).

**3. Users are copied in, not referenced.** There is no foreign key to `users`. `ON DELETE SET NULL`
would be an UPDATE, which the trigger refuses; this is the same collision as D124. And a deleted person
is exactly who an audit trail must still name.

**4. No SECURITY DEFINER function writes the log.** `mfarm_definer` has `BYPASSRLS`, so a definer that
took an org from its caller could file one org's event under another (architecture rule 7). Writes come
from the API with the org the request authenticated. They go through `withTenant` where there is a
tenant, so RLS checks the org a second time. Inside a system-pool transaction that already changes the
org's data (adding or removing a member), the event is written in that same transaction, so it commits
with the change or not at all.

**5. What is recorded.**
- Sign-in: success and failure (`auth.signin`, `ok` or `refused`).
- Sign-out (`auth.signout`).
- Members: added, removed, role changed, password reset (`member.*`).
- API keys: created and revoked (`apikey.*`).
- MFA: enrolled and disabled (`mfa.*`, used by ADR-0073).
- Org settings changed (`org.setting_changed`), each with its before and after values.
- A session released by someone other than the person or key that opened it
  (`session.released_other`). Releasing your own session is not recorded.
- The sign-up and password-reset kinds are reserved for the self-serve flow.

**6. A failed sign-in is filed in the target person's orgs.** One password covers every org a person
belongs to, so an attempt on it concerns each of those orgs (or only the org the attempt named). A
failed sign-in for an address nobody holds is written with no org. No tenant can read it, so the log
cannot be used to find out which addresses exist. Each attempt writes at most 20 rows, behind the
route's per-IP rate limit.

**7. Read by owners and admins only.** `GET /v1/account/audit` returns events newest first. It pages
with an id cursor (`nextBefore` → `before`), so new events cannot shift a page. It filters by kind
(`member.removed`) or by area (`member`), and `format=csv` exports up to 10,000 rows. The CSV defuses
cells that a spreadsheet would run as formulas: emails and user agents are chosen by whoever sent the
request. A member and an API key get a 403. The console page, Organisation → Audit log, is shown only
to owners and admins.

**8. Retention: 400 days by default.** The reaper deletes rows older than `AUDIT_RETENTION_DAYS`
(400 by default, 30 to 3650 allowed), 5,000 at a time. 400 days is a year and a month, long enough to
answer "who had access this time last year". A farm that needs a longer record exports the CSV, or
raises the setting.

## Consequences

- Every endpoint that changes access does one more write. Events are few, so the cost is small.
- Events before this migration do not exist. The page says that nothing earlier was kept.
- A deployment that runs the API on a second instance needs nothing new: the log is in the database.
- Org-less sign-in failures are kept for the same retention period and read by no one yet. A fleet
  operator view is possible later.

## Rejected

- **A `SECURITY DEFINER` write function.** It would bypass RLS on the one table where a misfiled row is
  a security fact.
- **Foreign keys to `users`.** They would turn a deleted person into a trigger violation, or into a row
  that no longer names them.
- **Reusing `infra_operations`.** That log is fleet-wide and operator-only. This one is per org and read
  by the org's admins.
- **Logging every request.** Most requests are not security events, and the log is only worth reading
  if every line in it matters.
