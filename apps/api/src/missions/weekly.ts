import { withSystem, withTenant } from '../db.ts';
import { enqueue } from '../integrations/outbox.ts';
import { POST_MESSAGE } from '../integrations/slack.ts';
import { missionTargets, TARGETS, type TargetsReport, type TargetStatus } from './targets.ts';

/**
 * THE WEEKLY SHADOW-MODE REPORT, IN SLACK (MFarm Arc P2-1, #310: "a weekly report to Slack against
 * these targets").
 *
 * Once a week has ended, every active Slack connection that names a channel for reports
 * (`config.reportsChannel`) and has a token is sent that week's targets, once. The outbox row's
 * deduplication key is the week, so a second process, a second tick or a restart queues nothing new.
 * It is queued at `MFARM_WEEKLY_REPORT_HOUR_UTC` on Monday (default 3, 08:30 in India), or at the
 * first tick after that.
 *
 * A connection made mid-week is sent the last complete week straight away; earlier weeks are never
 * sent. The numbers are `missions/targets.ts`, the same report the console shows.
 */

export const WEEKLY_KEY = 'targets-week:';

export function reportHourUtc(env: NodeJS.ProcessEnv = process.env): number {
  const h = Number(env.MFARM_WEEKLY_REPORT_HOUR_UTC);
  return env.MFARM_WEEKLY_REPORT_HOUR_UTC !== undefined && env.MFARM_WEEKLY_REPORT_HOUR_UTC !== '' && Number.isInteger(h) && h >= 0 && h <= 23 ? h : 3;
}

/** The Monday (UTC) that starts the week `now` is in. */
export function mondayOf(now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d;
}

/** The complete week due to be reported at `now`, as its Monday's date, or null before this week's hour. */
export function weekDue(now: Date, hourUtc: number): string | null {
  const monday = mondayOf(now);
  if (now.getTime() < monday.getTime() + hourUtc * 3_600_000) return null;
  return new Date(monday.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
}

const STATUS_WORDS: Record<TargetStatus, string> = {
  met: 'met', missed: 'missed', no_data: 'nothing to measure', no_budget: 'no budget agreed',
  in_progress: 'month not over', not_measured: 'not measured here',
};
const MARK: Partial<Record<TargetStatus, string>> = { met: '✅', missed: '❌' };
const pct = (n: number) => `${Math.round(n * 100)}%`;
const inr = (n: number) => `₹${n.toFixed(2)}`;

/** The message for one complete week of a report. Pure, for the tests. */
export function weeklyText(r: TargetsReport, week: string, app = 'MFARM'): string {
  const w = r.weeks.find((x) => x.week === week);
  const T = r.targets;
  const line = (status: TargetStatus, words: string, value: string) =>
    `${MARK[status] ?? '•'} ${words}: ${status === 'no_data' ? STATUS_WORDS.no_data : `${value}${value ? ', ' : ''}${STATUS_WORDS[status]}`}`;
  const day = new Date(`${week}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  if (!w) return `*${app} shadow mode, week of ${day}*\nThis week is outside the report.`;
  const ticket = w.missions.find((m) => m.kind === 'ticket');
  const others = w.missions.filter((m) => m.kind !== 'ticket');
  const lines = [
    `*${app} shadow mode, week of ${day}.* Missions test and report, and gate nothing.`,
    line(w.bugs.status, `Drafted bugs approved (target ${pct(T.bugPrecision)})`,
      w.bugs.precision === null ? '' : `${pct(w.bugs.precision)}, ${w.bugs.approved} of ${w.bugs.approved + w.bugs.rejected}`
        + (w.bugs.expired ? `; ${w.bugs.expired} expired unjudged` : '')),
    line(w.replays.status, `Saved tests passing ${T.replayRuns} of ${T.replayRuns} with no model (target ${pct(T.replayStability)})`,
      w.replays.ratio === null ? '' : `${w.replays.stable} of ${w.replays.tests - w.replays.tooFewRuns}`),
    line(w.ticketTime.status, `Ticket missions under ${T.ticketMinutes} minutes`,
      ticket ? `p50 ${ticket.p50Minutes}, p90 ${ticket.p90Minutes} min over ${ticket.finished}` : ''),
    line(w.cost.status, T.missionBudgetInr === null ? 'Model cost per mission' : `Model cost per mission (budget ${inr(T.missionBudgetInr)})`,
      w.cost.modelInrPerMission === null ? '' : `${inr(w.cost.modelInrPerMission)} over ${w.cost.missions}, ${w.cost.deviceMinutesPerMission} device min each`),
  ];
  if (others.length) lines.push(`• Other missions: ${others.map((m) => `${m.finished} ${m.kind.replace(/_/g, ' ')} (p50 ${m.p50Minutes} min)`).join(', ')}`);
  const v = r.realValue;
  lines.push(line(v.status, `Bugs people missed in the first ${T.realValueDays} days (target ${T.realValueBugs})`,
    v.since ? `${v.foundByMfarm} of ${v.approved} approved` + (v.alreadyKnown ? ` (${v.alreadyKnown} already known)` : '') : ''));
  lines.push(`Complete weeks of results in a row: ${r.weeksOfResults} of the ${TARGETS.weeksBeforeAutonomy} before any autonomy.`);
  return lines.join('\n');
}

interface Due { org_id: string; id: string; channel: string }

/** Queue the week due at `now` for every Slack connection that takes reports. Returns how many were queued. */
export async function queueWeeklyReports(now: Date, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const week = weekDue(now, reportHourUtc(env));
  if (!week) return 0;
  const key = `${WEEKLY_KEY}${week}`;
  const due = await withSystem(async (c) => (await c.query<Due>(
    `SELECT k.org_id, k.id, k.config->>'reportsChannel' AS channel
       FROM integration_connections k
      WHERE k.provider = 'slack' AND k.status = 'active' AND k.config ? 'reportsChannel'
        AND EXISTS (SELECT 1 FROM integration_credentials cr WHERE cr.connection_id = k.id AND cr.kind = 'token')
        AND NOT EXISTS (SELECT 1 FROM integration_outbox o WHERE o.connection_id = k.id AND o.dedupe_key = $1)`, [key])).rows);
  let queued = 0;
  for (const d of due) {
    // As of the end of that week's Monday-after: the reported week is complete, and is the newest but one.
    const report = await missionTargets(d.org_id, TARGETS.weeksBeforeAutonomy + 1, env, now);
    const out = await withTenant(d.org_id, (c) => enqueue(c, {
      orgId: d.org_id, connectionId: d.id, operation: POST_MESSAGE, dedupeKey: key,
      payload: { channel: d.channel, text: weeklyText(report, week) },
    }));
    if (out.created) queued += 1;
  }
  return queued;
}
