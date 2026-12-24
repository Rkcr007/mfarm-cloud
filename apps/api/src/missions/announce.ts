import { withSystem, withTenant } from '../db.ts';
import { enqueue } from '../integrations/outbox.ts';
import { POST_MESSAGE } from '../integrations/slack.ts';
import type { MissionRow } from './engine.ts';

/**
 * A MISSION SAYS WHAT IT FOUND WHERE THE TEAM READS (MFarm Arc P1-8, #306: "a summary posts to Slack").
 *
 * When a regression ends, its summary goes to every active Slack connection of the org that names a
 * reports channel and has a token: the same channel as the weekly report (`weekly.ts`). Through the
 * outbox (ADR-0059), keyed by the mission, so a report stage that runs twice posts once.
 *
 * `MFARM_CONSOLE_URL` (such as https://farm.example) makes the message link the mission; unset, it
 * names the mission's id, which the console opens by.
 */

export const MISSION_KEY = 'mission:';
const SHOWN = 10;

export interface Announced { headline: string; verdict: string; runs: Array<{ test: string; status: string }> }

const STATUS_WORDS: Record<string, string> = { failed: 'failed', error: 'reached no verdict', cancelled: 'was cancelled' };

/** The message. Pure, for the tests. */
export function missionText(m: Pick<MissionRow, 'id' | 'kind' | 'app_package' | 'trigger'>, a: Announced, consoleUrl?: string): string {
  const what = m.kind === 'regression' ? (m.trigger === 'schedule' ? 'Nightly regression' : 'Regression') : 'Mission';
  const mark = a.verdict === 'passed' ? '✅' : a.verdict === 'failed' ? '❌' : '⚠️';
  const base = consoleUrl?.replace(/\/+$/, '');
  const link = base ? `<${base}/#/ai/missions?m=${m.id}|Open the mission>` : `Mission ${m.id}`;
  const bad = a.runs.filter((r) => r.status !== 'passed' && r.status !== 'bug' && r.status !== 'fixed');
  const lines = [`${mark} *${what} of ${m.app_package}.* ${a.headline}`];
  for (const r of bad.slice(0, SHOWN)) lines.push(`• ${r.test.replace(/[<>&]/g, '')} ${STATUS_WORDS[r.status] ?? r.status}`);
  if (bad.length > SHOWN) lines.push(`• and ${bad.length - SHOWN} more`);
  lines.push(link);
  return lines.join('\n');
}

/** Queue the summary for each reports channel. Returns how many channels it was queued for. */
export async function announceMission(m: MissionRow, a: Announced, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const conns = await withSystem(async (c) => (await c.query<{ id: string; channel: string }>(
    `SELECT k.id, k.config->>'reportsChannel' AS channel
       FROM integration_connections k
      WHERE k.org_id = $1 AND k.provider = 'slack' AND k.status = 'active' AND k.config ? 'reportsChannel'
        AND EXISTS (SELECT 1 FROM integration_credentials cr WHERE cr.connection_id = k.id AND cr.kind = 'token')`,
    [m.org_id])).rows);
  if (!conns.length) return 0;
  const text = missionText(m, a, env.MFARM_CONSOLE_URL || undefined);
  await withTenant(m.org_id, async (c) => {
    for (const k of conns) {
      await enqueue(c, { orgId: m.org_id, connectionId: k.id, operation: POST_MESSAGE, dedupeKey: `${MISSION_KEY}${m.id}`, payload: { channel: k.channel, text } });
    }
  });
  return conns.length;
}
