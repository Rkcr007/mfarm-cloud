# ADR-0075 — the farm is watched from outside itself: an uptime check and a dead-man's switch

**Status:** Accepted · 2026-12-25 · #391 (repo half) · no migration · D119 is its other half (the
Slack webhook); the alert rules themselves are `deploy/observability/alerts.yml`

## Context

Every alert the farm has is evaluated by Prometheus and sent by Alertmanager, and both run on
`mfarm-cp`, the machine they watch. Read on 2026-12-25:

- Alertmanager's one receiver is Slack, and `deploy/secrets/slack_webhook_url` on `mfarm-cp` is
  empty (D119), so no alert reaches anybody;
- the project has no uptime check and no alert policy (`gcloud monitoring uptime list-configs` and
  `policies list` both empty);
- even with Slack installed, the failures that matter most are the ones this stack cannot report:
  the box down, Docker stopped, the obs stack not restarted after a reboot. They make it quiet,
  and quiet reads as healthy.

## Decision

1. **An uptime check from outside the machine.** Cloud Monitoring probes
   `https://farm.mfarm.app/health` every minute from several regions and matches the body
   (`"status":"ok"`), so a proxy's 200 error page is a failure. An alert policy e-mails when more
   than one region fails for 5 minutes. `deploy/outside-watch.sh` creates the channel, the check
   and the policy, finds each by name first (a re-run changes nothing) and has `--check`.
2. **The address is never in the repository.** It is passed as `ALERT_EMAIL` when the script runs
   and is stored only in the notification channel. The script does not print it.
3. **A dead-man's switch.** `MfarmWatchdog` (`vector(1)`) always fires. Alertmanager's first route
   sends it, and nothing else, to a webhook URL read from `/run/secrets/deadman_url`, every 5
   minutes. A heartbeat service outside Google (healthchecks.io's free plan) e-mails when the
   pings stop. This covers what the uptime check cannot: the console up and the alerting dead.
4. **No Alertmanager e-mail receiver.** It needs SMTP credentials on the box and the recipient in
   `alertmanager.yml`, a file in a public repository; the uptime check already e-mails from outside
   with neither.
5. CI's promtool job also runs `amtool check-config` on `alertmanager.yml`, so a route or receiver
   typo fails the PR instead of Alertmanager's start.

## Rejected

- **A cron `curl` on the device host.** The lab is stopped most of the time (ADR-0054 idle stop);
  a watcher that is off when the farm is idle watches nothing.
- **Grafana alerting or Prometheus' own `absent()` rules.** Both run on the same machine.
- **Putting the heartbeat URL or the address in `farm.env`.** A ping URL lets anyone silence the
  switch by pinging it; it is a secret file like the Slack webhook.

## Consequences

- Three owner steps, none in the repo: run `outside-watch.sh` with the address, create the
  heartbeat check and write its URL into `deploy/secrets/deadman_url`, install the Slack webhook.
  `docs/RUNBOOK.md`, "Watched from outside", has each with its test.
- `deploy/secrets/deadman_url` must exist before the obs stack is restarted: Compose refuses a
  missing secret file. `farm-up.sh` creates it empty; on the running `mfarm-cp` it is an owner step.
- An empty `deadman_url` means no pings, so the heartbeat service reports the farm down: loud, not
  silent.
- Uptime checks are free at one check per minute; healthchecks.io's free plan covers one check.
