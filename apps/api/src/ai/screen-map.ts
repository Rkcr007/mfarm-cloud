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
const NOT_A_MOVE = new Set(['report_issue', 'end_exploration', 'finish', 'replay_stopped', 'setup', 'record_try']);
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

// ---------------------------------------------------------------- between two builds (E3.2)

/**
 * WHAT A NEW BUILD ADDED OR CHANGED, WITH NO MODEL (E3.2). A screen's signature changes with its
 * layout, so "changed" cannot mean "the same signature": it means the same move, from the same
 * screen by the same control, now leads somewhere the old build never showed. Every other screen the
 * new build reached and the old one did not is new; one the old build's runs reached and the new
 * build's did not is not reached (gone, or only not visited: the diff cannot tell, and says so).
 */
export interface MapDiff {
  same: string[];
  changed: Array<{ screen: string; was: string; via: { from: string; label: string | null } }>;
  added: Array<{ screen: string; via: { from: string; label: string | null } | null }>;
  notReached: string[];
}

export function diffMaps(base: ScreenMap, head: ScreenMap): MapDiff {
  const inBase = new Set(base.screens.map((s) => s.screen));
  const inHead = new Set(head.screens.map((s) => s.screen));
  const baseMove = new Map(base.moves.map((m) => [`${m.from}|${m.label}`, m.to]));
  const changed: MapDiff['changed'] = [];
  const replaced = new Set<string>();
  for (const m of head.moves) {
    const was = baseMove.get(`${m.from}|${m.label}`);
    if (was && was !== m.to && !inBase.has(m.to) && !changed.some((c) => c.screen === m.to)) {
      changed.push({ screen: m.to, was, via: { from: m.from, label: m.label } });
      replaced.add(was);
    }
  }
  const firstWay = (sig: string) => {
    const m = head.moves.find((x) => x.to === sig);
    return m ? { from: m.from, label: m.label } : null;
  };
  return {
    same: [...inHead].filter((s) => inBase.has(s)),
    changed,
    added: [...inHead].filter((s) => !inBase.has(s) && !changed.some((c) => c.screen === s)).map((s) => ({ screen: s, via: firstWay(s) })),
    notReached: [...inBase].filter((s) => !inHead.has(s) && !replaced.has(s)),
  };
}

/** Screens an aimed exploration is told about, at most: more is a tour, not an aim. */
export const AIM_MAX = 8;

/**
 * The diff as an exploration's focus: how to reach each changed or new screen, in the controls' own
 * words, so a persona spends its turns there. Null when nothing changed.
 */
export function aimWords(diff: MapDiff): string | null {
  const way = (v: { from: string; label: string | null } | null) =>
    v?.label ? `the screen you reach by tapping “${v.label}”` : 'a screen this build added';
  const items = [
    ...diff.changed.map((c) => `${way(c.via)} (changed in this build)`),
    ...diff.added.map((a) => `${way(a.via)} (new in this build)`),
  ];
  if (!items.length) return null;
  const shown = items.slice(0, AIM_MAX);
  return `Spend your turns on what this build changed, and report what is wrong there: ${shown.join('; ')}`
    + `${items.length > shown.length ? `; and ${items.length - shown.length} more` : ''}.`;
}

/** Screens a persona is steered to at most, and taps on the way to one (E3.4). */
export const STEER_MAX = 6;
export const STEER_DEPTH = 5;

/**
 * COVERAGE STEERING (ADR-0064 §5.4, E3.4): the screens of a map that no PERSONA has reached — the
 * crawler's, a task's — each with the shortest way there in the controls' own words, from where the
 * runs start. A screen with no named way in is left out: there is nothing to tell a persona.
 */
export function unreachedPaths(map: ScreenMap, isPersona: (who: string) => boolean, max = STEER_MAX): string[] {
  const byPersona = new Set<string>();
  for (const l of map.lanes) if (isPersona(l.who)) for (const s of l.path) byPersona.add(s);
  const starts = [...new Set(map.lanes.map((l) => l.path[0]).filter((s): s is string => Boolean(s)))];
  const out = new Map<string, string[]>();
  for (const s of starts) out.set(s, []);
  // Breadth first over the named moves: the first way found to a screen is a shortest one.
  let frontier = starts;
  for (let depth = 0; depth < STEER_DEPTH && frontier.length; depth++) {
    const next: string[] = [];
    for (const from of frontier) {
      for (const m of map.moves) {
        if (m.from !== from || !m.label || out.has(m.to)) continue;
        out.set(m.to, [...out.get(from)!, m.label]);
        next.push(m.to);
      }
    }
    frontier = next;
  }
  // Nearest first: a screen one tap away is the cheapest to send a persona to.
  return map.screens
    .map((sc) => out.get(sc.screen))
    .filter((path, i): path is string[] => Boolean(path?.length) && !byPersona.has(map.screens[i]!.screen))
    .sort((x, y) => x.length - y.length)
    .slice(0, max)
    .map((path) => `tap ${path.map((l) => `“${l.slice(0, 40)}”`).join(', then ')}`);
}
