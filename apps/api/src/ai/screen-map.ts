/**
 * THE SCREEN MAP (ADR-0064 §5.2, AI Explore E3.1): where every persona went, computed from the steps
 * they recorded. No new store: a screen is a signature (signals.ts), a move is one step's action
 * followed by the next step's screen, and a tap is the element the action landed on (`target`).
 *
 * A person may say two cards are one screen (a dialog open and shut, a list empty and full): a merge
 * maps one signature onto another for that app, and survives into the next build's map (E3.2).
 */

export interface MapStep {
  n: number;
  /** The screen the step acted on (`signals.screen`); null on steps recorded before signals. */
  screen: string | null;
  tool: string | null;
  result: string | null;
  target: { text: string | null; label: string | null; id: string | null; x: number; y: number; width: number; height: number } | null;
  /** The coordinate space of `target` (`action.screen`). */
  size: { width: number; height: number } | null;
  screenshotUrl: string | null;
}

export interface MapRun { id: string; who: string; steps: MapStep[] }

export interface MapTap { x: number; y: number; width: number; height: number; label: string | null; count: number }

export interface MapScreen {
  screen: string;
  /** Where it was first seen, for its picture. */
  first: { runId: string; n: number; screenshotUrl: string | null };
  visits: number;
  who: string[];
  /** The control tapped to reach it the first time, in its own words, when there was one. */
  reachedBy: string | null;
  /** Taps made ON this screen, by where they landed, in `size`'s coordinates. */
  taps: MapTap[];
  size: { width: number; height: number } | null;
  /** Signatures merged into this card by a person. */
  merged: string[];
}

export interface MapMove { from: string; to: string; label: string | null; count: number }

export interface ScreenMap {
  screens: MapScreen[];
  moves: MapMove[];
  /** Each run's path through the screens, consecutive repeats folded. */
  lanes: Array<{ runId: string; who: string; path: string[] }>;
  /** For each persona (`who`), the screens somebody else reached and they did not. */
  unreached: Record<string, string[]>;
}

/** Steps that describe the screen rather than move on it: a finding, the end, a verdict, a plan. */
const NOT_A_MOVE = new Set(['report_issue', 'end_exploration', 'finish']);
const TOUCHES = new Set(['tap_element', 'tap_point', 'type_text']);

const nameOf = (t: MapStep['target']) => (t ? t.text || t.label || t.id || null : null);

export function buildScreenMap(runs: MapRun[], merges: ReadonlyMap<string, string> = new Map()): ScreenMap {
  const canon = (s: string): string => {
    let at = s;
    for (let hops = 0; hops < 8 && merges.has(at); hops++) at = merges.get(at)!;
    return at;
  };
  const screens = new Map<string, MapScreen>();
  const moves = new Map<string, MapMove>();
  const lanes: ScreenMap['lanes'] = [];
  const reached = new Map<string, Set<string>>();

  for (const run of runs) {
    // The moves, in order, and then where the run ENDED when that was recorded only by a step that
    // is not a move (its end, its last finding): the last move's screen is the one it acted on, not
    // the one it reached. A finding in between is left out, because it is anchored to the screen the
    // model decided on, which may be the one BEFORE that turn's tap.
    const ordered = run.steps.filter((s) => s.screen).sort((a, b) => a.n - b.n);
    const steps = ordered.filter((s) => s.tool && !NOT_A_MOVE.has(s.tool));
    const tail = ordered.at(-1);
    if (tail && tail !== steps.at(-1) && (!steps.length || tail.n > steps.at(-1)!.n)) steps.push({ ...tail, tool: null });
    const path: string[] = [];
    const seen = reached.get(run.who) ?? new Set<string>();
    reached.set(run.who, seen);
    steps.forEach((s, i) => {
      const sig = canon(s.screen!);
      let card = screens.get(sig);
      if (!card) {
        const before = steps[i - 1];
        card = {
          screen: sig, first: { runId: run.id, n: s.n, screenshotUrl: s.screenshotUrl }, visits: 0, who: [],
          reachedBy: before && canon(before.screen!) !== sig ? nameOf(before.target) : null,
          taps: [], size: s.size, merged: [],
        };
        screens.set(sig, card);
      }
      if (s.screen !== sig && !card.merged.includes(s.screen!)) card.merged.push(s.screen!);
      if (path.at(-1) !== sig) { card.visits++; path.push(sig); }
      if (!card.who.includes(run.who)) card.who.push(run.who);
      seen.add(sig);
      if (!s.tool) return; // the arrival: no tap, and no move out of it
      if (s.target && TOUCHES.has(s.tool) && s.result === 'ok') {
        const t = s.target;
        const hit = card.taps.find((x) => x.x === t.x && x.y === t.y && x.width === t.width && x.height === t.height);
        if (hit) hit.count++;
        else card.taps.push({ x: t.x, y: t.y, width: t.width, height: t.height, label: nameOf(t), count: 1 });
        card.size ??= s.size;
      }
      const next = steps[i + 1];
      if (next) {
        const to = canon(next.screen!);
        if (to !== sig) {
          const label = nameOf(s.target) ?? (s.tool === 'press_key' ? 'back' : s.tool);
          const key = `${sig}>${to}>${label}`;
          const m = moves.get(key) ?? { from: sig, to, label, count: 0 };
          m.count++;
          moves.set(key, m);
        }
      }
    });
    lanes.push({ runId: run.id, who: run.who, path });
  }

  const all = [...screens.keys()];
  const unreached: Record<string, string[]> = {};
  for (const [who, seen] of reached) unreached[who] = all.filter((s) => !seen.has(s));
  return {
    screens: [...screens.values()].sort((a, b) => b.visits - a.visits || a.screen.localeCompare(b.screen)),
    moves: [...moves.values()].sort((a, b) => b.count - a.count),
    lanes,
    unreached,
  };
}
