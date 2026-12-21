/**
 * A MISSION'S EVENTS (ADR-0058 §7, migration 075): every change of a stage's state is a row, and the
 * console reads them over SSE with the backlog first, the way a run's timeline works
 * (`executionEvents.ts`). The same three rules hold here:
 *
 * - an event is published only after its row has landed, and what is published is what came back;
 * - a listener is always released, and the map drops a mission with its last listener;
 * - the caps are hard, so a page left open in a hundred tabs cannot grow the process.
 *
 * Writers call `recordMissionEvent` inside the transaction that changed the state, and `publish`
 * once it has committed: an event that rolled back with its change must never have been seen.
 */
import type { PoolClient } from 'pg';
import { withTenant } from '../db.ts';

export type MissionEventKind =
  | 'mission_started' | 'stage_started' | 'stage_waiting' | 'stage_done' | 'stage_skipped'
  | 'stage_retry' | 'stage_failed' | 'mission_finished' | 'mission_cancelled';

export interface MissionEvent {
  id: number;
  missionId: string;
  stage: string | null;
  kind: MissionEventKind;
  detail: Record<string, unknown>;
  occurredAt: string;
}

interface Row { id: string; mission_id: string; stage: string | null; kind: MissionEventKind; detail: Record<string, unknown>; occurred_at: Date }
const toEvent = (r: Row): MissionEvent => ({
  id: Number(r.id), missionId: r.mission_id, stage: r.stage, kind: r.kind, detail: r.detail, occurredAt: r.occurred_at.toISOString(),
});

/** Inside the caller's transaction. Returns the row as stored, for `publish` after the commit. */
export async function recordMissionEvent(
  c: PoolClient, e: { orgId: string; missionId: string; stage?: string | null; kind: MissionEventKind; detail?: Record<string, unknown> },
): Promise<MissionEvent> {
  const r = await c.query<Row>(
    `INSERT INTO mission_events (mission_id, org_id, stage, kind, detail) VALUES ($1, $2, $3, $4, $5)
     RETURNING id, mission_id, stage, kind, detail, occurred_at`,
    [e.missionId, e.orgId, e.stage ?? null, e.kind, JSON.stringify(e.detail ?? {})]);
  return toEvent(r.rows[0]!);
}

export async function missionEvents(orgId: string, missionId: string, afterId = 0, limit = 1000): Promise<MissionEvent[]> {
  const r = await withTenant(orgId, (c) => c.query<Row>(
    `SELECT id, mission_id, stage, kind, detail, occurred_at FROM mission_events
      WHERE mission_id = $1 AND id > $2 ORDER BY id LIMIT $3`, [missionId, afterId, limit]));
  return r.rows.map(toEvent);
}

// ---------------------------------------------------------------- live listeners, in memory

const MAX_MISSIONS_WATCHED = 500;
const MAX_LISTENERS_PER_MISSION = 20;
type Listener = (e: MissionEvent) => void;
const listeners = new Map<string, Set<Listener>>();

/** Watch one mission. The caller MUST call the returned function on disconnect. Null at a cap. */
export function subscribeMission(missionId: string, fn: Listener): (() => void) | null {
  let set = listeners.get(missionId);
  if (!set) {
    if (listeners.size >= MAX_MISSIONS_WATCHED) return null;
    set = new Set();
    listeners.set(missionId, set);
  }
  if (set.size >= MAX_LISTENERS_PER_MISSION) return null;
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0) listeners.delete(missionId);
  };
}

export function watchedMissions(): number {
  return listeners.size;
}

/** After the commit. One broken listener never stops the others, nor reaches the writer. */
export function publish(events: MissionEvent[]): void {
  for (const e of events) {
    const set = listeners.get(e.missionId);
    if (!set) continue;
    for (const fn of set) {
      try { fn(e); } catch { /* the SSE handler's problem, not the writer's */ }
    }
  }
}
