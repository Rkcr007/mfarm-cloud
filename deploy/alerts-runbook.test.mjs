/**
 * Every alert has a runbook entry, and every entry is a live alert (MFarm Arc P1-10, #308).
 *
 * WHY THIS EXISTS. On 2026-12-22, 26 of the 35 rules in `alerts.yml` were not named anywhere in
 * `docs/RUNBOOK.md`. Each rule's description says what it means; what nobody had written down was
 * the first thing to DO, which is what a person woken by one needs. A rule added without an entry, or
 * an entry left behind for a rule someone deleted, now fails here instead of at 3am.
 *
 * Crude on purpose: rule names from `- alert:` lines, entries from the bold names in the runbook's
 * "Alerts and what to do" section. It cannot judge whether the advice is good, only that it exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const rules = [...readFileSync(join(root, 'deploy/observability/alerts.yml'), 'utf8').matchAll(/^\s*- alert: (\w+)\s*$/gm)].map((m) => m[1]);
const runbook = readFileSync(join(root, 'docs/RUNBOOK.md'), 'utf8');
const start = runbook.indexOf('\n## Alerts and what to do\n');
const end = runbook.indexOf('\n## ', start + 1);
const section = start === -1 ? '' : runbook.slice(start, end === -1 ? undefined : end);
const entries = [...section.matchAll(/^- \*\*`(\w+)`\*\*/gm)].map((m) => m[1]);

test('the rules are read at all', () => {
  assert.ok(rules.length >= 30, `found ${rules.length} rules: the pattern no longer matches alerts.yml`);
  assert.ok(section, 'docs/RUNBOOK.md has no "## Alerts and what to do" section');
});

test('every alert has an entry in the runbook', () => {
  const missing = rules.filter((r) => !entries.includes(r));
  assert.deepEqual(missing, [], `no runbook entry for: ${missing.join(', ')}`);
});

test('every entry is an alert that still exists, and none is listed twice', () => {
  const stale = entries.filter((e) => !rules.includes(e));
  assert.deepEqual(stale, [], `the runbook has entries for alerts that no longer exist: ${stale.join(', ')}`);
  assert.equal(new Set(entries).size, entries.length, 'an alert is listed twice');
});

test('an alert that links to the runbook links to that section', () => {
  for (const m of readFileSync(join(root, 'deploy/observability/alerts.yml'), 'utf8').matchAll(/runbook: (docs\/RUNBOOK\.md#\S+)/g)) {
    assert.equal(m[1], 'docs/RUNBOOK.md#alerts-and-what-to-do');
  }
});
