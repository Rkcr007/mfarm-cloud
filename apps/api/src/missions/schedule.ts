/**
 * AN EXPLORATION EVERY NIGHT (AI Explore E5.1, migration 086): each enabled schedule starts one explore
 * mission a day, at its hour (UTC), on the newest build of its app.
 *
 *   - CLAIMED IN ONE UPDATE: `last_started_on` is set to today where it was not, so two API processes
 *     (or two ticks) start a night once. A night that started nothing says why in `last_note`.
 *   - THE NEWEST BUILD, by upload time. With `only_new_builds` (the default) a night whose newest build
 *     is the one the schedule's last mission explored starts nothing: the same build again is the same
 *     money for much the same findings.
 *   - A new schedule whose hour has already gone today first runs tomorrow (`firstNight`), so saving
 *     one in the evening does not start eight explorations at once.
 *
 * A REGRESSION EVERY NIGHT (MFarm Arc P1-8, migration 089) is claimed the same way from
 * `regression_schedules`: every saved test of the app, on its newest build. `only_new_builds` is off
 * by default there: a regression on the same build again is how a flaky test shows itself.
 */
import { withSystem, withTenant } from '../db.ts';
import { startMission, type ExploreMissionSpec } from './engine.ts';
import { queueWeeklyReports } from './weekly.ts';

export const dayOf = (now: Date): string => now.toISOString().slice(0, 10);

/** `last_started_on` for a schedule saved now: today when its hour has gone, so it starts tomorrow. */
export const firstNight = (hourUtc: number, now: Date): string | null => (hourUtc <= now.getUTCHours() ? dayOf(now) : null);

interface Due {
  id: string; org_id: string; app_package: string; personas: string[]; brief: ExploreMissionSpec['brief'];
  only_new_builds: boolean; last_mission_id: string | null; created_by: string | null;
}

/** Start every schedule due at `now`. Returns the missions started. */
export async function startDueSchedules(now: Date, log?: { warn: (o: unknown, m: string) => void }): Promise<string[]> {
  const due = await withSystem(async (c) => (await c.query<Due>(
    `UPDATE explore_schedules SET last_started_on = $1::date, updated_at = now()
      WHERE enabled AND hour_utc <= $2 AND (last_started_on IS NULL OR last_started_on < $1::date)
      RETURNING id, org_id, app_package, personas, brief, only_new_builds, last_mission_id, created_by`,
    [dayOf(now), now.getUTCHours()])).rows);
  const started: string[] = [];
  for (const s of due) {
    let note: string | null = null;
    let missionId: string | null = null;
    try {
      const { build, lastBuild } = await withTenant(s.org_id, async (c) => ({
        build: (await c.query<{ id: string }>(
          `SELECT id FROM app_builds WHERE org_id = $1 AND package_name = $2 AND platform = 'android'
            ORDER BY created_at DESC LIMIT 1`, [s.org_id, s.app_package])).rows[0]?.id ?? null,
        lastBuild: s.last_mission_id ? (await c.query<{ build_id: string | null }>(
          'SELECT build_id FROM missions WHERE org_id = $1 AND id = $2', [s.org_id, s.last_mission_id])).rows[0]?.build_id ?? null : null,
      }));
      if (!build) note = `No Android build of ${s.app_package} has been uploaded yet.`;
      else if (s.only_new_builds && build === lastBuild) note = 'The newest build was already explored by the last night’s mission; no new build since.';
      else {
        missionId = await startMission(s.org_id, {
          kind: 'explore', trigger: 'schedule', appPackage: s.app_package, buildId: build, platform: 'android', region: null,
          environment: 'unknown', createdBy: s.created_by, spec: { personas: s.personas, brief: s.brief, scheduleId: s.id },
        });
        started.push(missionId);
      }
    } catch (err) {
      log?.warn({ err, schedule: s.id }, 'could not start a nightly exploration');
      note = `Could not start: ${(err as Error).message}`.slice(0, 500);
    }
    await withSystem((c) => c.query(
      `UPDATE explore_schedules SET last_note = $2, last_mission_id = COALESCE($3, last_mission_id), updated_at = now() WHERE id = $1`,
      [s.id, note, missionId]));
  }
  return started;
}

interface DueRegression {
  id: string; org_id: string; app_package: string; only_new_builds: boolean; last_mission_id: string | null; created_by: string | null;
}

/** Start every regression schedule due at `now`. Returns the missions started. */
export async function startDueRegressions(now: Date, log?: { warn: (o: unknown, m: string) => void }): Promise<string[]> {
  const due = await withSystem(async (c) => (await c.query<DueRegression>(
    `UPDATE regression_schedules SET last_started_on = $1::date, updated_at = now()
      WHERE enabled AND hour_utc <= $2 AND (last_started_on IS NULL OR last_started_on < $1::date)
      RETURNING id, org_id, app_package, only_new_builds, last_mission_id, created_by`,
    [dayOf(now), now.getUTCHours()])).rows);
  const started: string[] = [];
  for (const s of due) {
    let note: string | null = null;
    let missionId: string | null = null;
    try {
      const { build, lastBuild } = await withTenant(s.org_id, async (c) => ({
        build: (await c.query<{ id: string }>(
          `SELECT id FROM app_builds WHERE org_id = $1 AND package_name = $2 AND platform = 'android'
            ORDER BY created_at DESC LIMIT 1`, [s.org_id, s.app_package])).rows[0]?.id ?? null,
        lastBuild: s.last_mission_id ? (await c.query<{ build_id: string | null }>(
          'SELECT build_id FROM missions WHERE org_id = $1 AND id = $2', [s.org_id, s.last_mission_id])).rows[0]?.build_id ?? null : null,
      }));
      if (!build) note = `No Android build of ${s.app_package} has been uploaded yet.`;
      else if (s.only_new_builds && build === lastBuild) note = 'The newest build was already tested by the last night’s regression; no new build since.';
      else {
        missionId = await startMission(s.org_id, {
          kind: 'regression', trigger: 'schedule', appPackage: s.app_package, buildId: build, platform: 'android', region: null,
          environment: 'unknown', createdBy: s.created_by,
        });
        started.push(missionId);
      }
    } catch (err) {
      log?.warn({ err, schedule: s.id }, 'could not start a nightly regression');
      note = `Could not start: ${(err as Error).message}`.slice(0, 500);
    }
    await withSystem((c) => c.query(
      `UPDATE regression_schedules SET last_note = $2, last_mission_id = COALESCE($3, last_mission_id), updated_at = now() WHERE id = $1`,
      [s.id, note, missionId]));
  }
  return started;
}

/** The scheduler's timer, as the mission loop's: one turn at a time in a process. */
export function startScheduleLoop(intervalMs: number, log?: { warn: (o: unknown, m: string) => void }): () => void {
  let busy = false;
  const t = setInterval(() => {
    if (busy) return;
    busy = true;
    const now = new Date();
    void startDueSchedules(now, log)
      .catch((err: Error) => log?.warn({ err }, 'could not run the exploration schedules'))
      .then(() => startDueRegressions(now, log))
      .catch((err: Error) => log?.warn({ err }, 'could not run the regression schedules'))
      // The weekly shadow-mode report (Arc P2-1): a week once, whichever tick or process gets there.
      .then(() => queueWeeklyReports(now))
      .catch((err: Error) => log?.warn({ err }, 'could not queue the weekly reports'))
      .finally(() => { busy = false; });
  }, intervalMs);
  t.unref?.();
  return () => clearInterval(t);
}
