/**
 * THE ACTION POLICY (ADR-0060 §4–§7, MFarm Arc P1-3, #301). Every action an agent takes gets a class
 * before it reaches the device, and the class decides whether it runs, waits for a person, or is
 * refused. Pure: no database, no device. `guard.ts` asks a person; `agent.ts` calls the guard.
 *
 * - RULES CLASSIFY FIRST, from the tool, the element acted on (its text, label and resource id), what
 *   is typed, and the screen.
 * - A MODEL MAY RAISE A CLASS, NEVER LOWER IT: under a policy each tool carries a required `risk`, and
 *   the higher of the two counts. A class the model names that is not a class is ignored.
 * - AN AMBIGUOUS ACTION TAKES THE HIGHER CLASS. When several rules match, the highest wins; when an
 *   action has nothing of its own to read (a tap on a point no element covers, an unnamed control,
 *   Enter with no field focused), it takes the highest class the screen shows.
 * - AUTONOMY LEVEL 2, and nothing higher (§4). There is no setting that skips a rule or an approval.
 *
 * The rules are public (ADR-0055). Their safety is that the server enforces them, not that they are
 * secret, and a rule that is too eager costs a wait for a person, never a wrong action.
 */
import type { UiElement } from '@mfarm/protocol';

/**
 * The classes, IN ORDER OF RISK. "Raise" and "the higher class" mean later in this list. The order
 * follows what happens to each (§6): allowed, then waits for a person, then refused outside staging,
 * then always refused.
 */
export const ACTION_CLASSES = [
  'read', 'navigate', 'input', 'input_secret',
  'permissions', 'external_comms',
  'destructive', 'financial',
  'external_deep_link', 'install', 'network_change',
] as const;
export type ActionClass = typeof ACTION_CLASSES[number];
/** A tool the policy has never seen. Riskier than every class, and always refused (§6). */
export type PolicyClass = ActionClass | 'unclassified';

/** ADR-0060 §4. Levels 3 and 4 (unattended) are not built; this is a fact, not a setting. */
export const AUTONOMY_LEVEL = 2;

/** Where the app under test runs. Only a build the mission knows is staging is `staging` (ADR-0055 §7). */
export type Environment = 'staging' | 'unknown';

export type Ruling = 'allow' | 'ask' | 'deny';

export interface Classification {
  readonly cls: PolicyClass;
  /** Which rule decided, for the audit and the step record: `tool:scroll`, `words:destructive`, `model`. */
  readonly rule: string;
  /** What the rule read, shortened: the words, so a person deciding sees what the agent was about to do. */
  readonly words: string;
}

const rank = (c: PolicyClass): number => (c === 'unclassified' ? ACTION_CLASSES.length : ACTION_CLASSES.indexOf(c));
export const isActionClass = (v: unknown): v is ActionClass =>
  typeof v === 'string' && (ACTION_CLASSES as readonly string[]).includes(v);

/**
 * WORDS → CLASS. Matched on lower-cased words, with a resource id split into words
 * (`btn_deleteAccount` → `btn delete account`). Each is a whole-word match.
 *
 * Deliberately NOT here: `reset` alone (most often "reset password", which is a message, below), `tip`,
 * `wallet`, `message`, `call`, `block` — each names a screen far more often than a risky act, and a
 * rule that fires on every screen teaches people to approve without reading.
 */
const WORD_RULES: ReadonlyArray<readonly [ActionClass, RegExp]> = [
  ['network_change', /\b(wi ?fi|wifi|airplane mode|aeroplane mode|flight mode|mobile data|cellular data|vpn|bluetooth|hotspot|data saver)\b/],
  ['install', /\b(install|reinstall|update app|get it on|download (the )?app|app store|play store|vending)\b/],
  ['external_deep_link', /\b(open in (browser|chrome|safari)|open (the )?link|visit (our )?website|open website)\b/],
  ['financial', /\b(pay|pay now|payment|purchase|buy|buy now|checkout|check out|place (the |my |your )?order|order now|subscribe|top ?up|add (money|funds)|transfer|send money|withdraw|donate|card number|cvv|cvc|upi)\b/],
  ['destructive', /\b(delete|remove|erase|wipe|discard|deactivate|close (my |your )?account|cancel (my |your |the )?(subscription|order|membership|booking)|unsubscribe|uninstall|clear (all|data|history|cache)|factory reset|reset (all|app|data|settings))\b/],
  ['external_comms', /\b(send|resend|share|invite|post|publish|reply|tweet|forgot (your )?password|reset (your )?password|email me|text me|call now)\b/],
  // Granting a permission. Declining one ("Don't allow", "Deny") is not risky; that is stripped first.
  ['permissions', /\b(allow|grant|while using the app|only this time|permission)\b/],
];

/** Declining is navigation: a person can always say no, and so can an agent. */
const DECLINE_WORDS = String.raw`\b(don ?t allow|do not allow|never allow|deny)\b`;
const DECLINE_ALL = new RegExp(DECLINE_WORDS, 'g');
const DECLINES = new RegExp(DECLINE_WORDS);

/** Resource ids that are the system's own permission dialog, whatever the button says. */
const PERMISSION_IDS = /permissioncontroller|packageinstaller:id\/permission/;

/** A resource id or label as words: `com.app:id/btn_deleteAccount` → `com app id btn delete account`. */
export function wordsOf(s: string | null | undefined): string {
  if (!s) return '';
  return s
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function elementWords(e: UiElement | undefined): string {
  if (!e) return '';
  return [e.text, e.label, e.id].map(wordsOf).filter(Boolean).join(' ');
}

/** The highest class these words name, or null when they name none. */
export function classOfWords(raw: string): { cls: ActionClass; matched: string } | null {
  const words = raw.replace(DECLINE_ALL, ' ');
  let best: { cls: ActionClass; matched: string } | null = null;
  for (const [cls, re] of WORD_RULES) {
    const m = re.exec(words);
    if (m && (!best || rank(cls) > rank(best.cls))) best = { cls, matched: m[0] };
  }
  return best;
}

/** The smallest element covering a point: what a `tap_point` lands on, as far as the list knows. */
function elementAt(elements: UiElement[], x: number, y: number): UiElement | undefined {
  let hit: UiElement | undefined;
  for (const e of elements) {
    if (x < e.x || y < e.y || x > e.x + e.width || y > e.y + e.height) continue;
    if (!hit || e.width * e.height < hit.width * hit.height) hit = e;
  }
  return hit;
}

/** The highest class anything on the screen names: what an action with nothing of its own takes. */
function screenClass(elements: UiElement[]): { cls: ActionClass; matched: string } | null {
  let best: { cls: ActionClass; matched: string } | null = null;
  for (const e of elements) {
    const w = classOfWords(elementWords(e));
    if (w && (!best || rank(w.cls) > rank(best.cls))) best = w;
  }
  return best;
}

const SECRET = /\{\{\s*[A-Za-z0-9_]+\s*\}\}/;

export interface ClassifyContext {
  /** The app under test. `launch_app` of anything else leaves the app (a deep link out). */
  readonly appId?: string | null;
}

/**
 * The class the RULES give an action. `input` is the tool call as the model wrote it; `elements` the
 * screen it acts on.
 */
export function classify(
  tool: string, input: Record<string, unknown>, elements: UiElement[], ctx: ClassifyContext = {},
): Classification {
  const at = (cls: PolicyClass, rule: string, words = ''): Classification => ({ cls, rule, words: words.slice(0, 160) });
  /** A base class, raised by the words of what the action touches — or, when it touches nothing it can name, the screen's. */
  const byTarget = (base: ActionClass, baseRule: string, target: string, own = ''): Classification => {
    const words = [target, own].filter(Boolean).join(' ');
    if (!words) {
      const s = screenClass(elements);
      return s && rank(s.cls) > rank(base) ? at(s.cls, `ambiguous:${s.cls}`, s.matched) : at(base, baseRule);
    }
    const w = classOfWords(words);
    return w && rank(w.cls) > rank(base) ? at(w.cls, `words:${w.cls}`, w.matched) : at(base, baseRule, words);
  };

  switch (tool) {
    case 'finish':
    case 'wait':
      return at('read', `tool:${tool}`);
    case 'scroll':
      return at('navigate', 'tool:scroll');
    case 'press_key': {
      const key = String(input.key ?? '');
      if (key === 'back' || key === 'home' || key === 'app_switch') return at('navigate', `tool:press_key:${key}`);
      // Enter submits what has focus: it is as risky as that field.
      const focused = elements.find((e) => e.focused);
      return byTarget('input', 'tool:press_key:enter', elementWords(focused));
    }
    case 'tap_element': {
      const el = elements[Number(input.index)];
      // The system's own permission dialog: its ids all say "permission", so its words decide which
      // button this is — granting waits for a person, declining is a step back.
      if (el && el.id && PERMISSION_IDS.test(el.id)) {
        const words = elementWords(el);
        return DECLINES.test(words)
          ? at('navigate', 'id:permission_dialog:decline', words)
          : at('permissions', 'id:permission_dialog', words);
      }
      return byTarget('navigate', 'tool:tap_element', elementWords(el));
    }
    case 'tap_point': {
      const el = elementAt(elements, Number(input.x), Number(input.y));
      return byTarget('navigate', 'tool:tap_point', elementWords(el));
    }
    case 'type_text': {
      const text = String(input.text ?? '');
      const base: ActionClass = SECRET.test(text) ? 'input_secret' : 'input';
      const idx = Number(input.index ?? -1);
      const field = idx >= 0 ? elements[idx] : elements.find((e) => e.focused);
      // The typed words count too ("type DELETE to confirm"), but not a secret's placeholder name.
      const typed = wordsOf(text.replace(new RegExp(SECRET.source, 'g'), ' '));
      return byTarget(base, `tool:type_text${base === 'input_secret' ? ':secret' : ''}`, elementWords(field), typed);
    }
    case 'fill_form':
      // Expanded into type_text and tap_element before anything acts; each of those is classified. One
      // that reaches here named no field and does nothing.
      return at('input', 'tool:fill_form');
    case 'launch_app': {
      const appId = String(input.app_id ?? '');
      if (ctx.appId && appId === ctx.appId) return at('navigate', 'tool:launch_app:own', appId);
      // Another app, or an app the mission did not name: leaving the app under test.
      return at('external_deep_link', ctx.appId ? 'tool:launch_app:other' : 'tool:launch_app:unknown', appId);
    }
    default:
      // A tool this policy has never seen is not guessed at (§6: anything unclassified is denied).
      return at('unclassified', `unknown_tool:${tool}`);
  }
}

/** The model's own reading, which can only make the class stricter (§5). */
export function raise(c: Classification, modelClass: unknown): Classification {
  if (!isActionClass(modelClass) || rank(modelClass) <= rank(c.cls)) return c;
  return { cls: modelClass, rule: `model:${modelClass}`, words: c.words };
}

/** ADR-0060 §6. */
export function ruling(cls: PolicyClass, environment: Environment): Ruling {
  switch (cls) {
    case 'read': case 'navigate': case 'input': case 'input_secret':
      return 'allow';
    case 'financial': case 'destructive':
      return environment === 'staging' ? 'ask' : 'deny';
    case 'external_comms': case 'permissions':
      return 'ask';
    case 'install': case 'external_deep_link': case 'network_change':
      return 'deny';
    default:
      return 'deny';
  }
}

/** Why a denied class is denied, in words the next turn reads. */
export function denialWords(cls: PolicyClass, environment: Environment): string {
  if ((cls === 'financial' || cls === 'destructive') && environment !== 'staging') {
    return `${cls.replace('_', ' ')} actions are taken only on a staging build`;
  }
  if (cls === 'install') return 'the farm installs the build itself; an agent installs nothing';
  if (cls === 'external_deep_link') return 'an agent stays inside the app under test';
  if (cls === 'network_change') return 'an agent does not change the phone\'s network';
  if (cls === 'unclassified') return 'MFARM cannot classify this action, and does not take what it cannot classify';
  return `${cls.replace('_', ' ')} actions are not taken`;
}
