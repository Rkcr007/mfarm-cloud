# ADR-0074 — a farm can be rebuilt without its project: files, key and disk leave the machine

**Status:** Accepted · 2026-12-25 · #393 (repo half) · amends `deploy/README.md` "Known gaps" (the
app store's blobs) and the backup section

## Context

The first farm was lost on 2026-11-16 with everything in it: its trial billing closed, and the
machines, the backup bucket and the DNS zone, all in one project, became unreadable together (#320).
The rebuilt farm (`mfarm-cloud`) repeated that shape, read with `gcloud` on 2026-12-24 and again on
2026-12-25:

- the Postgres dumps go every 6 hours to `backup` and every 15 minutes to a bucket **in the same
  project and region**;
- the uploaded builds (`mfarm_appstore`) and the sessions' evidence (`mfarm_artifacts`) are docker
  volumes on the control plane's one disk, in **no** backup. A disk loss leaves rows pointing at
  files that are gone;
- `deploy/secrets/session_signing_key.pem` exists only on that disk. The AI vault's key is derived
  from it (ADR-0045, `apps/api/src/ai/vault.ts`), so a dump restored onto a new machine has every
  sealed AI secret and integration credential unreadable;
- no disk snapshot and no snapshot schedule.

The trial ends on 2027-03-04 (#394). If the same thing happens again, the dumps alone would not
bring the farm back.

## Decision

Three copies leave the machine, each one checked by something that runs, and each one can be
placed **outside the project**.

1. **Files beside the dumps.** `backup-offsite` also copies `BACKUP_FILES` (by default the app
   store and the artifact store, mounted read-only) to `<target>/files/<name>/` with
   `gcloud storage rsync`, which is incremental and never deletes remotely. The newest file is then
   found at its size, the same proof the dumps get. The evidence is a **separate receipt**,
   `.files-receipt` → `mfarm_backup_files_offsite_age_seconds` → `MfarmFilesNotOffsite` /
   `MfarmFilesOffsiteUnconfirmed` (warnings). A broken file copy must not make a healthy database
   backup look stale. Not inside the 6-hourly dump: the reason that file was left out before (a
   large slow archive instead of a small fast one) still holds; an incremental copy sends each
   content-addressed file once.
2. **More than one target.** `BACKUP_BUCKET` takes several `gs://` buckets, separated by spaces.
   Every target gets every upload and its own size check, and the receipt waits for all of them. A
   dual- or multi-region bucket is one target; its location is chosen when it is created. The second
   target belongs in another project or account, and creating it is the owner's step.
3. **The secrets in escrow.** `deploy/escrow-secrets.sh` copies every non-empty file in
   `deploy/secrets/` into Secret Manager as `mfarm-escrow-<name>`, adding a version only when the
   file changed, reading it back, and never printing a value (values go by `--data-file`; the
   comparison is of hashes inside a pipe). Secret Manager, not the backup bucket: the bucket holds
   the ciphertext the key opens, and one store holding both is one credential away from the whole
   vault. `ESCROW_PROJECT` puts the escrow in another project. `--restore <dir>` is the recovery.
4. **A daily disk snapshot.** `deploy/snapshot-schedule.sh` creates `mfarm-cp-daily` (daily at
   21:30 UTC, kept 14 days, stored in the multi-region `asia`) and attaches it to `mfarm-cp`'s boot
   disk, reading before it writes. It brings back the whole machine in minutes. It is still in the
   project, so it is the fast path, not the survival path.
5. **The drill proves all three.** `restore-drill.sh` keeps its hermetic database drill (CI), and
   gains `DRILL_FILES=<target>/files`, which downloads a sample and checks each file's sha256 against
   its own name (both stores are content-addressed, so no manifest is trusted), and `DRILL_ESCROW=1`,
   which restores the secrets from escrow and compares them with the machine's.

## Consequences

- RPO stays one dump interval (6 h) for the database and becomes ~15 minutes for files. RTO from a
  snapshot is minutes; from the outside copies, the runbook's rebuild plus a restore.
- The first file copy sends everything once; after that only new files. The bucket's 90-day
  lifecycle rule also applies to files, and a file the bucket expired but the farm still holds is
  copied again on the next run. Nothing here ever deletes remotely.
- Nothing changes on the farm until the owner acts: the deploy restarts only the API, so
  `backup-offsite` keeps its old definition until it is recreated, and the escrow, the snapshot
  schedule and the second bucket are cloud changes (the fix-all hand-over has the commands).
- Not built: point-in-time recovery (WAL archiving), and a copy of the Caddy certificates (they are
  re-issued on first start).
