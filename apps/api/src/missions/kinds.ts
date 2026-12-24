/**
 * EACH MISSION KIND ITS OWN STAGES (E5.1): the engine claims a stage, and the mission's kind says
 * whose handler runs it. A build smoke test's (P1-2), or an exploration's (`explore.ts`). A ticket
 * mission runs the smoke handlers, whose `understand` refuses it until P0-7 (#296).
 */
import { STAGES, type StageHandler, type StageName } from './engine.ts';
import { EXPLORE_STAGES } from './explore.ts';
import { SMOKE_STAGES } from './smoke.ts';

export const MISSION_STAGES = Object.fromEntries(STAGES.map((s) => [s,
  ((ctx) => (ctx.mission.kind === 'explore' ? EXPLORE_STAGES : SMOKE_STAGES)[s](ctx)) as StageHandler,
])) as Record<StageName, StageHandler>;
