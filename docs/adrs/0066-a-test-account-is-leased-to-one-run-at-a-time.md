# ADR-0066 — a test account is leased to one run at a time

**Status:** Accepted · 2026-12-24 · migration 091 · amends ADR-0045 (named secrets) · Arc P1-7 (#305)

## Context

A task signs in with named secrets: `{{LOGIN_EMAIL}}` and `{{LOGIN_PASSWORD}}` (ADR-0045). The org's
store holds one value per name, so every run that names them signs in as the same person. That is fine
for one run. A mission queues several AI runs (ADR-0058), and the runner drives up to
`MFARM_AI_MAX_CONCURRENT_RUNS` of them at once. Two in one account:

- log each other out, on an app that allows one session per account;
- change each other's data: one empties the basket the other is checking out;
- read each other's one-time codes.

The failures that follow look like the app's bugs, and both runs report them.

## Decision

**1. A pool is a set of secret names with several accounts behind it.** `test_account_pools` holds a
pool's name and the secret names it supplies: `BUYER` supplies `LOGIN_EMAIL`, `LOGIN_PASSWORD`, `OTP`.
Each account in `test_accounts` has a label (`Buyer 1`, never a value) and one sealed value for each
of those names. Values are sealed under a key of their own (HKDF info `mfarm test accounts v1`), with
the org, the account and the name as additional data, so a value copied to another account, or into
the store, does not open. `/v1/ai/account-pools` makes pools and accounts; like the store, it never
returns a value, and only a person or a full key may change it.

**2. The task does not change.** A task still names `{{LOGIN_EMAIL}}`. When the name belongs to a pool,
the run leases one of the pool's accounts and uses that account's values for every name the pool
supplies. A name belongs to the org's store or to one pool, never both: saving it in the other place
is refused with the place it is in. Moving a name into a pool makes the tests already written with it
safe to run in parallel, and nobody edits a test.

**3. One account, one run.** The lease is a row in `test_account_leases`, taken before the run asks
the hub for a phone, so a run waiting for an account holds no device. A unique index on the
account, among leases not yet released, makes a second holder impossible in the database, not only in
the code. A run takes its accounts before its first step, one per pool it names, in pool-name order,
so two runs that need the same two pools cannot each hold one and wait for the other. A pool with every
account in use makes the run wait, re-trying every 2 seconds, for up to
`MFARM_ACCOUNT_WAIT_MS` (default 10 minutes). After that the run ends `error`, saying which pool was
full and how many accounts it has.

**4. Released on every way out.** A run releases its leases where it revokes its keys: on a pass, a
failure, an error, a cancel, a setup that stopped. Three nets catch the paths that never get there:

- the control plane's restart sweep releases the leases of the runs it marks interrupted;
- once a minute, any lease whose run is no longer queued or running is released (`run_gone`);
- a lease expires on its own after `MFARM_ACCOUNT_LEASE_MAX_MS` (default 2 hours).

Each lease attempt applies the last two to its own org first, so a pool frees itself the moment
somebody needs it. A cancel or a deploy ends a run's wait. A pool with no account that has every value
is refused at the door (400) and, if one is emptied after a run was queued, ends the run at once
rather than after the wait.

**5. Values are secrets, so ADR-0045 holds for them.** The model never sees a leased value. It is
filled in only when keys are sent, masked in the element list, painted over in screenshots, and never
returned by any endpoint. A fixed one-time code is a value in the pool like any other. The run records
the LABEL of the account it held, so a failure can be traced to an account without showing what is in
it.

## What this does not do

- **WebDriver scripts.** A script that signs in types the values itself, and the store never gives a
  value out. A script keeps using its own runner's secrets.
- **A one-time code that changes.** A code sent by SMS or e-mail is read on the device or in an inbox,
  which is the app's test setup, not a value in the store.
- **Accounts nobody gave us.** A staging account is the owner's to create (#286). Until then, pools are
  built and tested with made-up accounts.
