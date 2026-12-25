/**
 * MFARM console.
 *
 * No framework and no build step: the API serves this file as-is under a CSP that forbids any
 * external origin, so what runs here is exactly what is in this file.
 *
 * Four rules worth keeping if this grows:
 *
 *   1. NOTHING IS RENDERED WITH innerHTML from server data. Device models, package ids and worker
 *      error strings all originate outside the browser, and `textContent` is what makes the CSP's
 *      script-src the second line of defence rather than the only one. `h()` below only ever
 *      creates text nodes, so a call site cannot opt out by accident.
 *   2. Every unsafe request carries the CSRF token. `api()` does it centrally.
 *   3. NOTHING IS RENDERED THAT THE API CANNOT ANSWER FOR. Where the design has a screen the
 *      control plane has no endpoint behind — team, activity, settings, evidence — this file states
 *      the gap in words instead of inventing the data. Each such omission is commented where it
 *      would otherwise be. The live view, logcat and screenshots left that list with ADR-0007 and
 *      are now driven by a real socket to a real device; every one of them is still gated on the
 *      device DECLARING the capability, which is the same rule under a different name.
 *   4. NO OPTIMISTIC UI ON DEVICE ACTIONS. The control plane cannot dial a worker; every app
 *      action is a job a heartbeat carries down. Nothing reports success before the worker does.
 */

import { ATTACHED, LiveSession, parseLogLine, parseHierarchy, nodeAt, selectorsFor } from '/live.js';
// Re-exported for the tests that drive the screen-without-video view (M4) with a real tree.
export { parseHierarchy };
import {
  geometryText, hasChrome, widthDp, classBlurb,
  deviceName, deviceClass, capacityText, freeText as classFreeText,
} from '/profiles.js';
import { iconSvg } from '/icons.js';
import { frameFor, buildFrame, applyFrame, staticFrame } from '/frame.js';

const $ = (id) => document.getElementById(id);
const root = document.documentElement;

/**
 * Element builder.
 *
 * Children that are strings become TEXT NODES — never markup. That is rule 1 made structural: there
 * is no argument to this function that can introduce an element from a string.
 */
function h(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = String(v);
    else if (k === 'html') throw new Error('h() does not accept html');
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'disabled' || k === 'hidden' || k === 'checked') n[k] = Boolean(v);
    // Written through CSSOM, never `setAttribute('style', …)`: the console's CSP is
    // `style-src 'self'` with no `'unsafe-inline'`, which kills the style ATTRIBUTE silently — it
    // parses and computes to nothing. Assigning properties on `n.style` is not blocked. Reserved
    // for values that actually change at runtime; everything static is a class in console.css.
    else if (k === 'style') Object.assign(n.style, v);
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else n.setAttribute(k, String(v));
  }
  add(n, kids);
  return n;
}

function add(parent, kids) {
  for (const k of kids.flat(4)) {
    if (k === null || k === undefined || k === false) continue;
    parent.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

/**
 * Replace an element's children the way `h()` appends them — skipping null, undefined and false.
 *
 * WHY THIS EXISTS RATHER THAN `el.replaceChildren(...)`. `replaceChildren` is the DOM's, and the
 * DOM stringifies anything that is not a Node: a `cond ? node : null` argument becomes the literal
 * TEXT "null" in the dialog. Every render function in this file is written in that ternary style
 * because `h()` has always dropped them, so the moment one is passed to `replaceChildren` instead,
 * the page grows a word nobody wrote.
 *
 * Found on the share dialog, where an absent error message rendered as "null" under the Create
 * button. The three dialogs below all had the same shape; none of their callers happened to omit
 * the optional argument that would have shown it, which is the only reason it had not been seen.
 */
export function fill(el, ...kids) {
  el.replaceChildren();
  add(el, kids);
  return el;
}

/* ---------------------------------------------------------------------------- state */

/**
 * Exported ONLY so the screen smoke test can seed it and call each screen (see
 * `apps/api/test/console-screens.test.ts`). Nothing in the browser imports this module, so the
 * export costs nothing at runtime and is not an invitation to reach in from elsewhere.
 */
export const state = {
  csrf: null,
  me: null,
  devices: [],
  // Devices somebody forgot (migration 069). Not part of `devices`, and never counted with them.
  forgotten: [],
  available: 0,
  sessions: [],
  apps: [],
  actions: [],
  /**
   * Runs — one row per CI job, not per test. The rollup is entirely server-side (`GET /v1/runs`):
   * counts, the window, and the build, which is named only when every session in the run installed
   * the same one. Nothing here derives a status, because a run has no end signal to derive one
   * from — a sequential suite ends every session before starting the next.
   */
  runs: [],
  /**
   * What the Runs screen is currently asking for, and where it has got to.
   *
   * HELD IN STATE RATHER THAN IN THE DOM so the 5s poll cannot undo a filter mid-typing: the poll
   * calls `refreshRuns()`, which reads this, so a refresh that landed while somebody was reading
   * page three used to reset them to page one of everything.
   */
  runsQuery: { q: '', status: '', cursor: null, more: false, loading: false, gen: 0 },
  /**
   * The machines, and what leaving them on costs (migration 050, `GET /v1/hosts`).
   *
   * Admin-only, so a member's console simply never fills this and every surface reading it has to
   * cope with an empty list rather than with a permission error.
   */
  hosts: { list: [], rate: null, loaded: false },
  /**
   * The Infrastructure Operations Center's payload (ADR-0038, `GET /v1/infra/overview`).
   *
   * ONE OBJECT FOR THE WHOLE PAGE, because the server assembles it in one request on purpose: the
   * health rollup is computed FROM the host and fleet snapshots, so fetching them separately would
   * eventually paint a green "Healthy" beside a host card that says unreachable. `generatedAt` is
   * the age of ALL of it, together.
   *
   * OPERATOR ONLY, so a non-operator's console never fills this and every surface reading it copes
   * with `null` rather than with a permission error.
   *
   * `error` is kept rather than swallowed. This page is the one somebody opens when they suspect
   * the farm is broken, and a blank screen is the least useful thing it could do at that moment —
   * so a failed load says so, in words, with when the numbers on screen were last true.
   */
  infra: { data: null, loaded: false, error: null, fetchedAt: 0, loading: false },
  /**
   * The open `EventSource`, or null. Held in state rather than in a module-scope variable so that
   * `closeOverlays`-style cleanup and the route change can both see it, and so a test can assert
   * that navigating away closed it.
   */
  infraStream: null,
  /**
   * The cloud estate (`GET /v1/infra/cloud`). Fetched when the section is opened rather than on the
   * poll: four cloud API calls on a five-second tick would be a rate-limit problem, and an estate
   * changes when somebody runs a gcloud command, not every five seconds.
   */
  infraCloud: { data: null, loaded: false, loading: false, error: null },
  /**
   * The operations log and the filters it is being read through.
   *
   * HELD IN STATE, NOT IN THE DOM — the same reason `runsQuery` is: the poll re-renders this screen,
   * and a filter that lived in an input would be reset under somebody's fingers every time it did.
   */
  /**
   * Host id → the label of the operation this browser is waiting on ("Starting…"). Client-side,
   * because the request can take the whole 25-second settle window and nothing on the server says
   * "somebody pressed it" until it answers. `power: 'starting'` takes over once it has.
   */
  infraPending: {},
  infraOps: { rows: [], facets: null, loaded: false, loading: false,
              filter: { actor: '', action: '', target: '', outcome: '', from: '' } },
  /** Metered consumption, fetched when Health is opened rather than on the 5s poll — see `loadUsage`. */
  usage: { byDay: [], total: null, window: null, loaded: false },
  /** `GET /runs/:id` for the run detail screen: the rollup plus every session in it. */
  runDetail: null,
  /** `GET /devices/:id/quarantine-log` for the device detail screen. One device at a time. */
  quarantineLog: null,
  /**
   * `GET /devices/:id` — the DETAIL read, which is a strictly larger row than the list's.
   *
   * The device screen used to draw from `state.devices`, the 5s fleet poll, and that is where its
   * "Last reset" row came from: the list projection did not carry `last_reset_at`, so the field
   * read "not reported" on every device in the fleet, forever, and looked exactly like a farm that
   * had never reset anything.
   *
   * `last_reset_at` IS IN THE LIST NOW — Health needs it per device (D1), which makes it a fleet
   * fact rather than a one-screen one. `hostLastSeenAt` and `resetAttempts` stay list-absent for
   * the original reason: a fleet poll should not carry what only one screen reads.
   *
   * The poll row stays the FALLBACK, so the screen paints immediately on navigation and fills in
   * rather than showing a skeleton over facts it already has.
   */
  deviceDetail: null,
  /** GET /sessions/:id for the session we hold — the only source of expiresAt and dataPlane. */
  held: null,
  heldFetchedAt: 0,
  /** The action the cockpit / apps view is currently following to an outcome. */
  action: null,
  upload: null,
  /** GET /sessions/:id for whatever session the cockpit is showing — held or long ended. */
  detail: null,
  /** The build the cockpit's tool picker has selected, kept across re-renders. */
  pickedApp: null,
  /**
   * The session whose handover substitution the person has acknowledged.
   *
   * Per-session and in memory only: "I know, keep it" is a fact about this session and this sitting.
   * Persisting it would silence the notice for a DIFFERENT session that made the same substitution,
   * which is the one place it most needs to be said.
   */
  acceptedHandover: null,
  route: { name: 'devices', id: null },

  /**
   * The live view for the cockpit's current session.
   *
   * One at a time, deliberately. Two open viewers means two peer connections relaying video for the
   * same person, and on a relayed path that is twice the egress for nothing — so navigating away
   * tears the old one down before anything else opens.
   */
  live: null,
  liveState: 'idle',
  liveDetail: null,
  liveStats: { fps: 0, kbps: 0, rtt: null, ice: null },
  /** Ring buffer of parsed logcat lines, plus what the dock is filtering to. */
  /**
   * `scope` is 'app' or 'all'. It defaults to 'app' the moment a build is installed on the session,
   * because §17 of the product direction is explicit: do not dump raw logcat into the main UI.
   * Measured on a real session, 37% of the lines were one system service retrying a connection.
   */
  /**
   * `scope: 'all'` — D23, and the default is the whole defect.
   *
   * It was `'app'`. On the lab, with the build installed, launched and visibly on screen, that
   * matched **0 of 270 lines**: every tag a Cuttlefish instance emits is a system one (`adbd`,
   * `logd`, `WifiService`, `SatelliteController`), and there is no `ActivityManager` line at all —
   * which is precisely the fallback `visibleLog`'s comment says the name match relies on. So the
   * first thing anybody saw on a healthy session was an empty pane reading "0 / 260 lines".
   *
   * The scope stays, because on a device that DOES tag its lines it is the right lens. It is now
   * something you turn on, not something that turns your log off before you have seen it.
   */
  /**
   * `levels` is four switches, not one threshold (ADR-0041). Debug starts OFF because on a real
   * Cuttlefish it is most of the buffer — and its chip still shows how many lines that hides.
   */
  log: { lines: [], filter: '', levels: { E: true, W: true, I: true, D: false }, follow: true, dropped: 0, scope: 'all' },
  /** Which panel of the cockpit's dock is in front. A view choice, so it survives navigation. */
  dock: 'logs',
  /**
   * Which kind of device the fleet screen is showing (spec §25).
   *
   * View state, not a query: the fleet is already in memory and small, so filtering here costs
   * nothing and — unlike a server-side filter — cannot disagree with the counts in the page head.
   */
  deviceKind: 'all',
  /** Screenshots taken this session. Data urls, in memory only — nothing persists them yet. */
  shots: [],
  /** The Device conditions card's fields (ADR-0077), reset when the session changes. */
  conditions: { sessionId: null, lat: '', lng: '', busy: false, network: '3g', netBusy: false, capBusy: false },
  /** The network log open in the Evidence card (ADR-0079): one at a time. */
  harView: { id: null, entries: null, error: null },
  /**
   * The ORGANISATION screens. Loaded on demand rather than with the fleet: this changes when a
   * person changes it, not every five seconds, and polling it would spend requests on nothing.
   *
   * `newKey` holds a freshly minted secret for exactly as long as the page shows it. It is never
   * written anywhere else, because the server cannot return it a second time.
   */
  /**
   * `retiredKeys` is the disclosure on the API keys card, and it is view state rather than data:
   * a revoked key never becomes interesting again, so the page opens with them folded away and the
   * count on the button is the only trace they leave.
   *
   * `snippetLang` is which client the Connect-your-suite card is showing. Held here rather than in
   * a closure because `render()` rebuilds the screen from scratch, so a local would reset the
   * picker to WebdriverIO every time the poll brought a device.
   */
  org: { members: [], keys: [], loaded: false, newKey: null, newKeyLabel: null,
         retiredKeys: false, snippetLang: 'wdio' },
  /** The security audit log page (ADR-0072): one page of events at a time, newest first. */
  audit: { events: [], nextBefore: null, loaded: false, loading: false, kind: '', failed: null },
  /**
   * The pairing screen's own state — ADR-0014.
   *
   * `machine` is what the agent SAID about itself, held between the two halves of an approval:
   * inspect, look at it, then confirm. That gap is the whole mitigation for the flow's one real
   * weakness — somebody talked into typing a code they were sent — so it is a deliberate stop
   * rather than an extra click to be optimised away later.
   *
   * The code lives here rather than in the input element because a poll-driven re-render replaces
   * the DOM underneath it, and half-typed input that vanishes is worse than no screen at all.
   */
  pair: { code: '', machine: null, busy: false, error: null, enrollments: [], loaded: false },
  /**
   * This org's tunnels (migration 052) — a device reaching a host on the customer's network.
   *
   * Loaded on demand like the other ORGANISATION screens, not on the five-second poll: the list
   * changes when somebody starts or stops a client, and polling it would spend a request per tick
   * on a screen that is usually not open.
   */
  tunnels: { items: [], loaded: false, loading: false },
  /**
   * AI testing (ADR-0043). The DRAFT lives here, not in the textarea, for the reason `pair.code`
   * does: the five-second poll re-renders the screen, and a half-typed test that vanishes is worse
   * than no screen at all.
   */
  ai: {
    runs: [], loaded: false, loading: false, pricing: null, pricingLoading: false, busy: false,
    detail: null, detailLoading: false, stepN: null,
    draft: { prompt: '', profile: 'flash', platform: 'android', appId: '', region: '' },
    /** Saved tests (C6). `save` is the name box under the prompt — in state for the draft's reason. */
    tests: [], testsLoaded: false, testsLoading: false,
    /**
     * The org's secrets (ADR-0045): NAMES only — the API never returns a value. `secretForm.value` is
     * the one place a value exists in the console, from the moment it is typed until it is saved.
     */
    secrets: { items: [], loaded: false, loading: false },
    personas: { items: [], loaded: false, loading: false },
    /** AI Explore (E2.5): the start form, and the findings of the build being looked at. */
    explore: {
      form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      /** The build's screen map (E3.1), and the two cards a person picked to merge. */
      map: { build: null, data: null, loaded: false, loading: false, failed: false },
      pick: [],
      /** What this build changed since another of the same app (E3.2). */
      diff: { build: null, base: null, data: null, loading: false, failed: false },
    },
    secretForm: { name: '', value: '', busy: false },
    // Test-account pools (ADR-0066): names out, values only in, as for secrets.
    accountPools: { items: [], loaded: false, loading: false },
    poolForm: { name: '', names: '', busy: false },
    /** The release check (ADR-0068): each app's screens a release must keep from capture, and the form. */
    secureScreens: { items: [], loaded: false, loading: false },
    releaseForm: { app: '', lines: '', build: '', busy: false },
    accountForm: null,
    /** MFarm Arc (P1-2, P1-3): missions, the open one, the start form, and the approval queue. */
    missions: { items: [], loaded: false, loading: false },
    /** The nightly explorations (E5.1), one per app; read on the Explore tab. */
    schedules: { items: [], loaded: false, loading: false },
    mission: null,
    missionForm: { build: '', staging: false, busy: false },
    approvals: { items: [], recent: [], loaded: false, loading: false, busy: null, drafts: {} },
    save: { open: false, name: '', runOnUpload: false, busy: false },
    /** Failure diagnoses (C8), by session id: `{ items, loaded, loading, busy }`. */
    diag: {},
    /** The list's status filter — one of `AI_FILTERS`. */
    filter: 'all',
    /** Set by a run's "Recording & log", so that session page can lead back to the run. */
    cameFrom: null,
    /** GO / NO-GO for starting a run (ADR-0044), as `GET /v1/ai/readiness` answers it. */
    readiness: null, readinessLoading: false,
    /** The list's address with its filters — see `setRoute`. */
    listHash: null,
    /** The run page's More menu (the run id it is open for), and its recording & log panel. */
    menu: null, panel: null,
    /** Runs this tab started or watched, by id → a label — see `checkWatchedRuns`. */
    watch: {},
    /** A saved test being edited: `{ id, name, prompt, profile, runOnUpload, busy, loading }`. */
    edit: null,
  },
  /**
   * Artifacts for the session detail screen, keyed by session id.
   *
   * Per session rather than one org-wide list: a session's evidence is only ever looked at from
   * that session, and a farm that has been running for a fortnight has more artifacts than anyone
   * wants delivered to a page that shows six of them.
   */
  artifacts: { sessionId: null, items: [], failures: [], results: [], loaded: false },
  /**
   * The TESTS a session reported, for the run screen — keyed by session id, fetched on demand.
   *
   * WHY ON DEMAND AND NOT ON THE RUN PAYLOAD. `GET /v1/runs/:id` returns a row per session with a
   * COUNT, and returning every test name with it would put a suite's entire result set on a screen
   * that opens to show eight rows: a nightly run of two hundred sessions at forty tests each is
   * eight thousand rows nobody asked for. `/v1/sessions/:id/results` already answers this exactly,
   * per session, so expanding one row costs one request and expanding none costs nothing.
   *
   * Keyed rather than single-valued — unlike `artifacts` — because several rows can be open at
   * once, which is the whole point: comparing what two sessions ran is the question this closes.
   */
  runTests: {},
  /** The `?watch=` intent already acted on, so a re-render does not re-seek — see `sessionFailureCard`. */
  watchHonoured: null,
  /** The session whose Tests card is showing all of them rather than the first few. One at a time,
   *  because only one session screen is ever on screen. */
  testsExpanded: null,
  /** This org's evidence retention (migration 046). Loaded by the Settings screen. */
  retention: { loaded: false, saving: false, retentionDays: null, autoDelete: null, maxDays: null },
  /**
   * The CAPTURED log — the artifact a finished session left behind, read in the page.
   *
   * Separate from `state.log`, which is the LIVE dock's ring buffer. The two answer different
   * questions and are never both useful: the dock is for a device somebody is watching, and this is
   * for a session that is over, which is when a log is actually read.
   */
  capturedLog: { sessionId: null, text: null, partial: false, loading: false, error: null,
                 level: 'ALL', query: '', windowed: true },
  // The WebDriver steps for whichever session the cockpit is showing (migration 041). Keyed by
  // session for the same reason `artifacts` is: navigating between two sessions must never show one
  // session's steps under the other's heading.
  commands: {
    sessionId: null, items: [], truncated: false, loaded: false,
    /** First `seq` of each collapsed run the reader has opened. Cleared when the session changes. */
    expanded: new Set(),
  },
  /**
   * The element inspector. `nodes` is the last dump, `picked` the node under the last click.
   *
   * A dump is a snapshot, not a subscription: the screen moves and the tree goes stale, so `at`
   * records when it was taken and the panel says so rather than quietly describing a screen that
   * is no longer there.
   */
  inspect: { on: false, nodes: [], picked: null, at: null, loading: false, error: null },
  // The screen of a device with no video (M4) — see `stillMode`.
  still: { url: null, seq: 0, takenAt: null, tried: false, loading: false, again: false, error: null, secure: false, w: 0, h: 0, caps: [], device: null, timer: null },
  /**
   * The device panel's live DOM, kept across renders so the <video> is never destroyed.
   * See `stagePanel`. Cleared only when the viewer closes.
   */
  stage: null,

  /** What the launch screen has selected, kept across re-renders and across a queued wait. */
  launch: { appId: null, deviceId: null, ttlMinutes: 60, launchAfterInstall: true },
  /** The bring-up in progress: `{ sessionId, steps, appId, error }`. */
  bringup: null,

  poll: null,
  tick: null,
  palIndex: 0,
  /**
   * Which lens the Fleet is showing. DERIVED from the route by `parseHash`, never set on its own —
   * two places holding "which lens" is how the URL and the highlighted tab come to disagree the
   * first time somebody presses back.
   */
  lens: 'capacity',
  error: null,
  /**
   * When the data on screen was last known to be true.
   *
   * Read only by the API-loss toast, and it is what turns "the connection is down" into something
   * somebody can act on: a fleet page from forty seconds ago is worth trusting, one from twenty
   * minutes ago is not, and the console has no business deciding that on the reader's behalf.
   */
  lastGoodAt: null,
};

/** Sessions that still hold a device. Anything else cannot be acted on. */
const LIVE_SESSION_STATES = new Set(['ALLOCATING', 'ACTIVE']);

/**
 * Device state → how it reads in the UI.
 *
 * The enum is the API's vocabulary, not a person's. Every entry pairs a word with a tone, and the
 * markup always adds a dot and a piece of context beside it — colour never carries the state.
 */
const DEVICE_STATE = {
  READY:          { label: 'Available', tone: 'ok',     note: 'Allocatable now' },
  RESERVED:       { label: 'Reserved',  tone: 'accent', note: 'Allocated, session not live yet' },
  SESSION_ACTIVE: { label: 'In use',    tone: 'accent', note: 'A session is holding it' },
  // Neither names a snapshot (#345): a host resets by snapshot or by powerwash (CF_RESET_MODE), and
  // the device reports the same states for both.
  BOOTING:        { label: 'Booting',   tone: 'warn',   note: 'Starting up' },
  CLEANING:       { label: 'Resetting', tone: 'warn',   note: 'Being reset to a clean state' },
  // Not "Recovering", which reads as something happening TO the device by itself. An operator
  // authorised this and is waiting on the answer; "Preparing" is what the device is doing for them.
  PREPARING:      { label: 'Preparing', tone: 'warn',   note: 'Recovering from quarantine — it is not available until it passes a health check' },
  QUARANTINED:    { label: 'Quarantined', tone: 'bad',  note: 'Out of the pool; needs somebody to look at it' },
  OFFLINE:        { label: 'Offline',   tone: '',       note: 'The host has not reported it' },
  EVICTED:        { label: 'Evicted',   tone: '',       note: 'Removed from the fleet' },
};

/**
 * An OFFLINE device whose own agent said why — "Its agent says it is not on USB" — or nothing.
 *
 * D62. Before the agent could say so, OFFLINE's generic note ("The host has not reported it") was
 * the only sentence available, and for a phone that was rebooting it was false: the host had
 * reported it, precisely. Only for OFFLINE — the mark means nothing beside any other state.
 */
const awayNote = (d) => (d?.state === 'OFFLINE' && d.away?.reason ? `Its agent says ${d.away.reason}` : null);

/**
 * States a device comes back from ON ITS OWN — the ones "busy" honestly describes.
 *
 * Deliberately a set of the states that RESOLVE, not the complement of READY. `QUARANTINED`,
 * `OFFLINE` and `EVICTED` need somebody to do something, and grouping them under "busy" on the
 * Launch screen told a tester to wait for a device that was never coming. Found by exploratory
 * testing on 2026-08-31: the Launch screen said `1 busy` for a handset the Health screen — reading
 * the same API — correctly called `Quarantined`.
 */
const BUSY_STATES = new Set(['RESERVED', 'SESSION_ACTIVE', 'CLEANING', 'BOOTING', 'PREPARING']);
/** The busy states in which somebody actually HAS the device. The rest are resets on their way back. */
const HELD_STATES = new Set(['RESERVED', 'SESSION_ACTIVE']);

const SESSION_STATE = {
  QUEUED:     { label: 'Queued',     tone: 'warn' },
  ALLOCATING: { label: 'Allocating', tone: 'accent' },
  ACTIVE:     { label: 'Active',     tone: 'ok' },
  ENDING:     { label: 'Ending',     tone: 'warn' },
  ENDED:      { label: 'Ended',      tone: '' },
  FAILED:     { label: 'Failed',     tone: 'bad' },
};

/**
 * AMBER, NOT RED, and this is the same rule the run screen already holds.
 *
 * These are the FARM's own errands — an install, a screenshot, a logcat, a recording — and a failed
 * one is an incident, never a statement about the customer's test. Drawn in `bad` they sat on the
 * session screen in exactly the red a failing test gets, two rows of it, saying "the session ended
 * before this action reached the device" — which is the S2 capture losing a race with a
 * ten-second beat, working as designed. Somebody scanning a red session for what broke read that
 * first.
 *
 * `docs/EXECUTION_ROADMAP.md` S4 calls this out on the run screen — *"red is reserved for a test
 * failing; an incident stays amber"* — and the session screen was the one place that had not
 * learned it.
 */
const ACTION_STATE = {
  PENDING: { label: 'Queued',    tone: 'warn' },
  DONE:    { label: 'Succeeded', tone: 'ok' },
  FAILED:  { label: 'Did not run', tone: 'warn' },
};

/**
 * EVERY KIND THE WORKER CAN REPORT, not only the three that carry an app.
 *
 * `video-start` and `video-stop` were missing, so Recent Activity rendered the raw kind beside an
 * em dash standing in for the package name a video action does not have — "video-start — —
 * succeeded", eight times over, on three different screens. A kind absent from this map is a row
 * that reads like a bug even when the action succeeded.
 */
const KIND_LABEL = {
  install: 'Install',
  launch: 'Launch',
  uninstall: 'Uninstall',
  'video-start': 'Started recording',
  'video-stop': 'Stopped recording',
  settings: 'Device settings',
};

/** The kinds that act on a build. Everything else must not render an app segment at all. */
const APP_KINDS = new Set(['install', 'launch', 'uninstall']);

/**
 * The capability vocabulary the control plane actually reads.
 *
 * Rendered as present-or-absent rather than present-or-hidden: `app-install` is checked by
 * POST /sessions/:id/app-actions before it will queue anything, so a device without it needs to say
 * so in the UI or the disabled Install button has no explanation.
 */
// The three resets are mutually exclusive and all three are listed, so a device shows which one it
// has and which it does not. Leaving `install-reset` out did not hide it — unknown capabilities
// still render below — but it greyed out `session-reset` beside it, which reads as "this phone has
// no reset" when it has a different one, on purpose (ADR-0012).
const KNOWN_CAPS = ['app-install', 'webdriver', 'snapshot-reset', 'session-reset', 'install-reset', 'screen-stream', 'logcat', 'screenshot'];

/**
 * Failure classification (spec §18).
 *
 * The point of showing this at all is that "failed" has meant two unrelated things — your app is
 * broken, and our farm is broken — and a report that cannot tell them apart teaches people to
 * ignore red. So the class is what gets the colour: `test` is the only one that is the product's
 * fault, and the other two are visually the farm admitting something.
 */
const FAILURE_CLASS_LABEL = {
  'test': 'Test',
  'infrastructure': 'Infrastructure',
  'device-health': 'Device health',
};

const FAILURE_REASON_LABEL = {
  'assertion-failure': 'an assertion failed',
  'application-crash': 'the app under test crashed',
  'adb-failure': 'adb stopped responding',
  'appium-failure': 'the automation server failed',
  'device-disconnected': 'the device disconnected',
  'usb-failure': 'the USB connection failed',
  'agent-failure': 'the MFARM agent failed',
  'network-failure': 'the network failed',
  'low-storage': 'the device ran out of storage',
  'low-battery': 'the device battery was too low',
  'device-locked': 'the device was locked',
  'device-unresponsive': 'the device stopped responding',
};

/**
 * One tag naming a failure's class, with the specific reason as its tooltip.
 *
 * Class in the label and reason in the title rather than both inline: a list of twelve failures is
 * scanned for the SHAPE of the problem, and twelve different reason strings defeat that. The reason
 * is one hover away for the row that turns out to matter.
 */
function failureTag(cls, reason) {
  const label = FAILURE_CLASS_LABEL[cls] || cls;
  return h('span', {
    // `test` is the product's problem and stays neutral — it is the ordinary case a red pill
    // already covers. The farm's own faults are marked, because those are the ones a person is
    // being asked to discount.
    class: `failtag ${cls === 'test' ? '' : 'farm'}`.trim(),
    title: reason ? `${label}: ${FAILURE_REASON_LABEL[reason] || reason}` : label,
    text: label,
  });
}

/**
 * Real device or virtual one (spec §25).
 *
 * Derived from `tier` rather than stored, because the tier is already the truth and a second field
 * saying the same thing is a second field that can disagree with it. Everything that is not a
 * handset is virtual — a new virtual tier should appear as VIRTUAL without anyone remembering to
 * add it here, while a new PHYSICAL tier is a decision someone must make deliberately.
 */
const isRealDevice = (d) => d.tier === 'physical';
const deviceKindOf = (d) => (isRealDevice(d) ? 'real' : 'virtual');

const DEVICE_KINDS = [
  ['all', 'All'],
  ['virtual', 'Virtual'],
  ['real', 'Real'],
];

/* ---------------------------------------------------------------------------- transport */

/**
 * One call site for every request, so the credential rules live in one place.
 *
 * `credentials: same-origin` is what sends the session cookie. The CSRF header is attached to
 * anything that is not a safe method, and a 401 anywhere means the session died underneath us —
 * password changed, removed from the org, logged out in another tab — so the console returns to the
 * sign-in screen rather than rendering half a page of stale data.
 */
async function api(path, { method = 'GET', body, raw } = {}) {
  const headers = {};
  if (body !== undefined && !raw) headers['content-type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD' && state.csrf) headers['x-mfarm-csrf'] = state.csrf;

  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)),
  });

  if (res.status === 401 && state.me) {
    signedOut();
    throw new Error('Your session ended. Please sign in again.');
  }

  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    // THE STATUS TRAVELS WITH THE ERROR. Without it a caller can only match on the message string,
    // which is server copy and changes; the sign-in screen needs to tell "wrong password" (401)
    // apart from "too many attempts" (429) and from a farm that never answered, and it was written
    // reading `err.status` off an error that never had one — a branch that could not fire.
    const err = new Error(data?.error?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.error?.code;
    // The org began requiring two-step sign-in while this console was open (ADR-0073): every request
    // now says so, and the console shows the setup instead of a page of refusals.
    if (res.status === 403 && err.code === 'mfa_enrollment_required' && state.me) {
      state.me.mfa = { ...(state.me.mfa || {}), enrollmentRequired: true };
      render();
    }
    // How long a refusal lasts, when the farm said (D120): the poll's notice tells the person.
    const retryAfter = Number(res.headers?.get?.('retry-after'));
    if (res.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfter = retryAfter;
    throw err;
  }
  return data;
}

function safeJson(t) { try { return JSON.parse(t); } catch { return null; } }

/* ---------------------------------------------------------------------------- formatting */

function bytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function when(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

/**
 * `2 September` — a DAY, for a headline.
 *
 * `when()` is a full locale datetime, which is right in a metadata row where somebody may be
 * correlating with a log, and wrong in a sentence: "Out of the pool since 02/09/2026, 02:03:48"
 * asks a reader to parse a timestamp to learn a fact that is three days old. The precise value is
 * still one row away, in Metadata, and the pill beside this carries the relative age.
 */
function day(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  return d.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    // The year only when it is not this one. On a farm where almost everything happened this year
    // it is four characters of noise, and on the one row where it matters its absence would be a
    // lie by omission.
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/** Relative time, coarse on purpose: nobody needs "1m 43s ago" in a list. */
function ago(iso) {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 45) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

/** mm:ss, for anything that ticks. Tabular numerals stop it reflowing. */
function clock(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '00:00';
  const s = Math.floor(ms / 1000);
  const hr = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return hr > 0 ? `${hr}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * A LENGTH IN WORDS — "20 minutes", not "20:00".
 *
 * `clock()` is mm:ss and it is right where a number is TICKING: a lease counting down wants a
 * stable, monospaced shape that changes every second. It is wrong in a sentence. "Released by you
 * at 14:29, after 20:00" reads as two clock times, and the second one is a duration — a person has
 * to stop and work out that 20:00 is twenty minutes rather than eight in the evening.
 *
 * Coarse on purpose, like `ago`. Nobody reading "how long did I hold that device" needs the
 * seconds, and offering them invites the same misreading in a smaller way.
 */
function lengthInWords(from, to) {
  if (!from) return '—';
  const ms = (to ? new Date(to) : new Date()) - new Date(from);
  if (!Number.isFinite(ms) || ms < 0) return '—';
  /**
   * FLOORED, NOT ROUNDED — D25, and it is about agreement rather than accuracy.
   *
   * `clock()` truncates, so a 6.5-second session rendered "00:06 held for" beside a sentence
   * reading "after 7 seconds": one card stating one fact as two numbers. Prose that rounds up is
   * marginally friendlier on its own and contradicts the figure printed next to it, which is worse.
   * Both now count the same whole seconds.
   */
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const hr = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${hr}h ${rest}m` : `${hr} hour${hr === 1 ? '' : 's'}`;
}

export function duration(from, to) {
  if (!from) return '—';
  return clock((to ? new Date(to) : new Date()) - new Date(from));
}

/**
 * How long ONE TEST took, from a raw millisecond count the suite reported.
 *
 * NEITHER OF THE TWO HELPERS ABOVE FITS, and reaching for one of them is a bug rather than a style
 * choice. `duration(from, to)` takes INSTANTS — called as `duration(0, ms)` it returns "—", because
 * `0` is falsy and it reads that as "no start", which is the kind of wrong that renders quietly.
 * `clock()` is mm:ss, which is right for a lease ticking down and says "00:08" for an eight-second
 * test — a clock face where a person wants a length.
 *
 * The step table's `${ms}ms` is right for a WebDriver command and wrong here by three orders of
 * magnitude: a two-minute test would read "118422ms".
 */
export function testLength(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  /**
   * EXACTLY ZERO IS NOT A MEASUREMENT, so it renders as nothing rather than as "0ms".
   *
   * No test takes zero milliseconds. A zero here means the suite did not time it — which is the
   * ordinary case for a SKIPPED test, where there was nothing to time — and "0ms" states a
   * measurement that was never taken. Blank says the same true thing without the claim.
   */
  if (ms === 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1000)}s`;
}

const short = (id) => (id ? String(id).slice(0, 8) : '—');

/**
 * WHAT A SESSION'S DEVICE IS CALLED — the copy deck's naming rule, applied to the last places that
 * were still leaking an internal name.
 *
 * `session.device` is the worker's LOCAL ID: `dd-cf-1`, `cf-2`, `scale-7`. It is a real handle and
 * it belongs in a details panel or a copyable field, but the copy deck is explicit that a device is
 * addressed by WHAT IT IS — and six places were putting the local id in a heading, a sidebar and a
 * toast. The top bar already did this correctly, which is exactly why it took a screenshot of the
 * SIDEBAR to notice that "dd-cf-1" was sitting under "YOUR SESSION" while "MFARM X1 Pro" sat above
 * it in the header.
 *
 * Falls back to the local id rather than to nothing: a session whose device has since been evicted
 * still has to say something, and the raw handle is more use than an em-dash.
 */
function deviceLabel(sess) {
  const d = sess?.deviceId ? deviceById(sess.deviceId) : null;
  return d ? deviceName(d) : (sess?.device || short(sess?.deviceId));
}

/* ---------------------------------------------------------------------------- live counters */

/**
 * A counter the 1s tick rewrites IN PLACE.
 *
 * The first version of this file re-rendered the whole page every second to move these numbers, and
 * that is a real bug rather than a waste: a rebuild between a person's mousedown and their mouseup
 * destroys the node the click was headed for, and the click is simply lost. Buttons on this console
 * release devices, so silently dropping one is not acceptable. The tick now repaints these spans
 * and nothing else, and `render()` refuses to run while a pointer is down.
 *
 * `kind` is 'until' (counts down to an instant) or 'since' (counts up from one).
 */
function ticker(kind, iso, { prefix = '', suffix = '', cls = '' } = {}) {
  const n = h('span', { class: `tnum ${cls}`.trim() });
  n.dataset.tick = kind;
  n.dataset.at = iso || '';
  n.dataset.prefix = prefix;
  n.dataset.suffix = suffix;
  paintTicker(n);
  return n;
}

function paintTicker(n) {
  const at = n.dataset.at;
  const body = !at ? '—'
    : clock(n.dataset.tick === 'until' ? new Date(at) - Date.now() : Date.now() - new Date(at));
  n.textContent = `${n.dataset.prefix}${body}${n.dataset.suffix}`;
}

/**
 * A lease bar that drains without a re-render.
 *
 * The width is written through CSSOM (`el.style.width`), which the CSP permits — unlike a `style`
 * attribute, which it drops on the floor.
 */
function leaseBar(fromIso, untilIso) {
  const i = h('i');
  i.dataset.from = fromIso || '';
  i.dataset.until = untilIso || '';
  paintBar(i);
  return h('div', { class: 'bar lease' }, i);
}

function paintBar(i) {
  const until = new Date(i.dataset.until).getTime();
  const from = new Date(i.dataset.from).getTime();
  const total = until - from;
  if (!Number.isFinite(total) || total <= 0) { i.style.width = '0%'; return; }
  i.style.width = `${Math.max(0, Math.min(100, ((until - Date.now()) / total) * 100))}%`;
}

/* ---------------------------------------------------------------------------- primitives */

/**
 * Status pill: a dot, a label, and — where we genuinely know it — WHEN.
 *
 * THE RULE THE WHOLE PALETTE RESTS ON is that colour never carries meaning alone. Delete every hue
 * from this console and each state still reads as a word and a time. That is what lets the light
 * theme re-derive every hex without a state becoming ambiguous, and it is why the dot is not
 * optional on a state pill.
 *
 * `at` RENDERS ADJACENT, NEVER INSIDE, and both halves of that matter. A pill that grows to hold
 * "2 minutes ago" stops being the fixed-width token you can scan down a column of; and the pill
 * states a CONDITION while the timestamp states WHEN IT WAS OBSERVED — two facts that age
 * differently, because a stale poll invalidates the second without touching the first.
 *
 * WHY `at` IS NOT REQUIRED HERE, which the handover asks for and this deliberately does not do.
 * Requiring it would only be honest if every state had a truthful timestamp to give, and this
 * control plane does not have one for a device's state: `devices.updated_at` moves on capability
 * and automation-endpoint changes too, so rendering it as "READY since" would put a precise wrong
 * number under a status — the exact failure the rule exists to prevent. Where a real timestamp
 * exists — quarantine, recovery, lease, session start — it is passed and shown. Closing the gap
 * properly needs a `state_changed_at` column, which is a migration and not a stylesheet.
 *
 * So: passed where it is true, absent where it would be invented. A missing timestamp is a gap
 * somebody can see; a fabricated one is not.
 */
function pill(label, tone, opts = {}) {
  const el = h('span', { class: `pill ${tone || ''}`.trim(), title: opts.title || null },
    opts.dot === false ? null : h('span', { class: `dot ${tone || ''} ${opts.live ? 'live' : ''}`.trim() }),
    // `labelId` makes the text paintable. Anything that changes every second belongs in a painter,
    // not in a render — see `renderIfChanged`.
    opts.labelId ? h('span', { id: opts.labelId, text: label }) : label,
  );
  if (!opts.at) return el;
  return h('span', { class: 'pill-row' }, el, h('span', { class: 'pill-at', text: ago(opts.at) }));
}

function chip(label, present) {
  return h('span', { class: present === undefined ? 'chip' : `chip ${present ? 'yes' : 'no'}` }, label);
}

function kv(pairs) {
  const dl = h('dl', { class: 'kv' });
  for (const [k, v, mono] of pairs) {
    dl.append(h('dt', { text: k }), h('dd', { class: mono ? 'mono' : '', text: v ?? '—' }));
  }
  return dl;
}

/** A mono value with a Copy button that says "Copied" for 1.6s and then stops saying it. */
function copyrow(value, label = 'Copy') {
  const btn = h('button', {
    class: 'btn tiny ghost',
    type: 'button',
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(value);
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = label; }, 1600);
      } catch {
        toast('Could not copy', 'Select the text instead — the clipboard was refused.', 'bad');
      }
    },
  }, label);
  return h('div', { class: 'copyrow' }, h('code', { text: value }), btn);
}

function btn(label, cls, onclick, opts = {}) {
  return h('button', {
    class: `btn ${cls || ''}`.trim(),
    type: 'button',
    onclick,
    disabled: opts.disabled,
    title: opts.title || null,
  }, label, opts.kbd ? h('kbd', { text: opts.kbd }) : null);
}

/**
 * A device drawn small — a card, a table row, a picker, a palette result.
 *
 * THE SAME COMPONENT AS THE COCKPIT, at a different width. That is the point of stage 3 rather than
 * a nicety: a device is recognisable by its SHAPE before its name is read, and a shape is only
 * recognisable if it is the same shape everywhere. A 720×1280 device is visibly stubbier than a
 * 1080×2340 one at 24px, so somebody scanning a fleet list can see which panel they are about to
 * get without reading a geometry string.
 *
 * `tiny` drops the cast shadow, the contact ellipse and the rails. Below about 56px those are three
 * pixels of grey that make a row look dirty rather than deep — the aspect and the corner radius
 * still carry every bit of the information.
 */
function deviceThumb(device, height = 44) {
  const el = staticFrame(device, height);
  if (height <= 64) el.dataset.scale = 'tiny';
  return el;
}

function card(title, opts = {}, ...kids) {
  const head = title
    ? h('div', { class: 'card-head' },
        h('p', { class: opts.micro === false ? 'card-title' : 'micro', text: title }),
        opts.aside || null)
    : null;
  return h('section', { class: `card ${opts.class || ''}`.trim() }, head, ...kids);
}

function empty(title, body) {
  return h('p', { class: 'empty' }, h('strong', { text: title }), body || null);
}

function timeline(items) {
  return h('ul', { class: 'timeline' }, items.map((it) =>
    h('li', { class: it.tone || '' },
      h('p', { class: 'tl-title', text: it.title }),
      it.note ? h('p', { class: 'tl-note', text: it.note }) : null,
      // One way onward at most, e.g. the session a failure happened in.
      it.action ? h('p', { class: 'tl-act' }, btn(it.action.label, 'tiny ghost', it.action.onclick)) : null,
    )));
}

/* ---------------------------------------------------------------------------- toasts */

/**
 * Always a title AND a body, and the body is always specific.
 *
 * "Success" tells nobody anything; "Install queued — waiting for the device worker · com.acme.finance"
 * tells them what to expect and how long it might take.
 */
function toast(title, body, kind = '', opts = {}) {
  const box = $('toasts');

  /**
   * `key` REPLACES rather than stacks.
   *
   * Without it, a condition that re-reports — the API being unreachable, which is re-checked every
   * five seconds — produces a column of identical toasts, and the third one pushes the first out of
   * a box that holds three. A keyed toast is one toast whose body is rewritten in place, which is
   * also what lets it be REMOVED when the condition clears.
   */
  if (opts.key) box.querySelector(`[data-toast-key="${opts.key}"]`)?.remove();
  while (box.children.length >= 3) box.firstElementChild.remove();

  const el = h('div', { class: `toast ${kind}`.trim() },
    h('p', { class: 't-title', text: title }),
    body ? h('p', { class: 't-body', text: body }) : null,
    // ONE action at most, and it takes the toast with it: "Open" on a run that just finished.
    opts.action
      ? h('p', { class: 't-act' }, h('button', {
          class: 'btn tiny', type: 'button',
          onclick: () => { el.remove(); opts.action.onclick(); },
        }, opts.action.label))
      : null,
  );
  if (opts.key) el.dataset.toastKey = opts.key;

  /**
   * SUCCESS AUTO-DISMISSES; A WARNING OR AN ERROR STAYS.
   *
   * A toast that says something went well has done its whole job in four seconds. A toast that says
   * something is wrong has not: it is describing a condition that is still true, and taking it away
   * on a timer leaves the reader looking at a page that appears fine. So the failing kinds get a
   * dismiss control instead of a timer, and the caller can take them down when the condition
   * actually resolves.
   */
  if (kind === 'warn' || kind === 'bad') {
    el.append(h('button', {
      class: 'toast-x', type: 'button', title: 'Dismiss',
      onclick: () => el.remove(),
    }, icon('x', 14)));
  } else {
    // Longer when it offers something to press: four seconds is enough to read, not to reach.
    setTimeout(() => el.remove(), opts.action ? 10_000 : 4200);
  }
  box.append(el);
  return el;
}

/** Take down a keyed toast, if it is up. Used when the condition it describes has cleared. */
function clearToast(key) {
  $('toasts').querySelector(`[data-toast-key="${key}"]`)?.remove();
}

/* ---------------------------------------------------------------------------- dialog */

let dialogOpen = false;

/** Which filling of the one `#dialog` element is on screen, so a late answer cannot close another. */
let dialogSeq = 0;

/**
 * OVERLAYS GIVE FOCUS BACK, AND KEEP IT WHILE OPEN (ADR-0041).
 *
 * A keyboard user who opened Share from a failure row and pressed Escape used to land on <body>,
 * at the top of the page, and had to Tab back through everything to find the row. The opener is
 * remembered on the way in and focused on the way out; while an overlay is open, Tab cycles inside it
 * rather than wandering into the page underneath the scrim.
 */
let overlayOpener = null;

function rememberOpener() {
  if (!overlayOpener) overlayOpener = document.activeElement;
}

/**
 * `role` is per opening (#364). The one `#dialog` element was always `alertdialog`, which tells a
 * screen reader to interrupt with its contents; right for "Stop this host?", wrong for a form or a
 * screenshot. `confirmDialog` asks for `alertdialog`; every other filling is a `dialog`.
 */
function openedDialog(role = 'dialog') {
  rememberOpener();
  dialogOpen = true;
  $('dialog').setAttribute('role', role);
  // Every opener comes through here, so every filling of `#dialog` gets its own number (#332).
  dialogSeq += 1;
  $('dialog').dataset.seq = String(dialogSeq);
}

function trapFocus(e) {
  const box = !$('dialog').hidden ? $('dialog') : !$('palette').hidden ? $('palette') : null;
  if (!box) return false;
  const stops = [...box.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea, a[href]')];
  if (!stops.length) return false;
  const first = stops[0];
  const last = stops[stops.length - 1];
  const at = document.activeElement;
  if (!box.contains(at) || (e.shiftKey && at === first) || (!e.shiftKey && at === last)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return true;
  }
  return false;
}

/** The line under a dialog's fields where a refusal is said. Hidden until there is one. */
const dialogErrorLine = () => h('p', { class: 'error-text mt-md', role: 'alert', hidden: true });

/**
 * RUN A DIALOG'S ACTION WITH THE DIALOG STILL OPEN, and close it only when the action went through
 * (#332).
 *
 * Both helpers used to close first and await second, so every refusal closed the form it came from:
 * a quarantine with no reason lost the dialog, and "Add someone" with no address threw away the
 * password it had generated. The person had to find the button and start again, reading the reason
 * in a toast across the screen.
 *
 * An action that throws keeps the dialog: the message goes on the line under the fields and the
 * button comes back. An action that returns closes it. The button is disabled while the request is in
 * flight, because a second press on a slow farm is a second quarantine, key or user.
 *
 * A LATE ANSWER CLOSES ONLY ITS OWN DIALOG. If the person pressed Escape meanwhile, or the action
 * opened another dialog (which refills the same element), this one is no longer on screen. Its error
 * then goes to a toast, and success closes nothing.
 */
async function runInDialog(button, errorLine, action) {
  const d = $('dialog');
  const seq = d.dataset.seq;
  const stillOurs = () => !d.hidden && d.dataset.seq === seq;
  button.disabled = true;
  errorLine.hidden = true;
  try {
    await action();
  } catch (e) {
    const message = e?.message || String(e);
    if (stillOurs()) {
      errorLine.textContent = message;
      errorLine.hidden = false;
      button.disabled = false;
    } else {
      toast('That did not go through', message, 'bad');
    }
    return;
  }
  if (stillOurs()) closeOverlays();
}

/**
 * Bring the page up to date after an action that WENT THROUGH. A failure here is not the action's:
 * thrown inside a dialog, it would keep the dialog open over something already done, and the second
 * press would make a second key (#332).
 */
async function refreshAfterDone(done, refresh) {
  try {
    await refresh();
  } catch (e) {
    toast(`${done}. This page has not caught up yet`, e?.message || String(e), 'warn');
  }
}

/** Never `confirm()`: a modal dialog blocks the page, and this console polls behind it. */
function confirmDialog({
  title, lead, removes, removesLabel = 'This will remove', keeps,
  fields, cancel = 'Cancel', confirm, confirmClass = 'danger-solid', onConfirm,
}) {
  const d = $('dialog');
  const errorLine = dialogErrorLine();
  const go = btn(confirm, confirmClass, () => runInDialog(go, errorLine, onConfirm));
  fill(d,
    h('h2', { id: 'dialog-title', text: title }),
    h('p', { class: 'help mt-xs', text: lead }),
    /**
     * `removesLabel` EXISTS FOR THE INFRASTRUCTURE OPERATIONS, and it is not a cosmetic knob.
     *
     * This inset has always been headed "This will remove", which is exactly right for releasing a
     * SESSION's device: the list is what the reset takes away. An infrastructure confirmation has
     * to state an IMPACT, and most of that impact is not a removal: a drain leaves running sessions
     * alone and keeps the machine powered and billing. Putting "the machine stays on at ₹65/hour"
     * under a heading that says "this will remove" would be the dialog contradicting itself at the
     * moment somebody is deciding.
     *
     * THE SAME FOR ANY LIST OF STEPS. Releasing a quarantine and resuming recovery list what will
     * happen next, and both read "This will remove: the host is asked to reset the device" until
     * #334. A list that is not removals passes `removesLabel`; the default is for removals only.
     */
    removes?.length ? h('div', { class: 'inset mt-lg' },
      h('p', { class: 'micro', text: removesLabel }),
      h('ul', { class: 'mt-xs' }, removes.map((r) =>
        h('li', { class: 'help' }, '— ', r))),
    ) : null,
    keeps ? h('p', { class: 'ok-text help mt-md', text: keeps }) : null,
    // An optional input, for the one thing an operator should be able to say at the moment they act
    // — WHY. `formDialog` collects fields and asks no permission; this asks permission and may also
    // collect one. Two dialogs would be two places for Escape, the scrim and focus to drift.
    fields?.length ? h('div', { class: 'stack mt-lg' }, fields) : null,
    errorLine,
    h('div', { class: 'row end mt-xl' },
      btn(cancel, 'ghost', closeOverlays),
      go,
    ),
  );
  d.hidden = false;
  $('scrim').hidden = false;
  openedDialog('alertdialog');
  d.querySelector('.btn.ghost')?.focus();
}

/**
 * A dialog that collects something, as opposed to `confirmDialog` which only asks permission.
 *
 * Same element and same scrim, so Escape and the backdrop close it the way they close the other one.
 * The submit button is primary rather than `danger-solid`: these dialogs add access, they do not
 * remove it, and reusing the destructive styling for both teaches people to ignore red.
 */
function formDialog({ title, lead, fields, submit, onSubmit }) {
  const d = $('dialog');
  const errorLine = dialogErrorLine();
  const go = btn(submit, 'primary', () => runInDialog(go, errorLine, onSubmit));
  fill(d,
    h('h2', { id: 'dialog-title', text: title }),
    lead ? h('p', { class: 'help mt-xs', text: lead }) : null,
    h('div', { class: 'stack mt-lg' }, fields),
    errorLine,
    h('div', { class: 'row end mt-xl' },
      btn('Cancel', 'ghost', closeOverlays),
      go,
    ),
  );
  d.hidden = false;
  $('scrim').hidden = false;
  openedDialog();
  // Focus the first thing a person has to type into, not the cancel button.
  (d.querySelector('input:not([disabled])') || d.querySelector('.btn.ghost'))?.focus();
}

/**
 * EXPORTED so a test that opens a dialog can put it away again.
 *
 * Every confirmation reuses one `#dialog` element, so a test that leaves one open leaks it into the
 * next test's assertions — which is how a suite starts agreeing with itself instead of with the
 * page.
 */
export function closeOverlays() {
  $('dialog').hidden = true;
  delete $('dialog').dataset.kind;
  $('palette').hidden = true;
  $('scrim').hidden = true;
  dialogOpen = false;
  const back = overlayOpener;
  overlayOpener = null;
  // Only if it is still on the page: a confirm that navigated has replaced the row that opened it.
  if (back?.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
}

$('scrim').addEventListener('click', closeOverlays);

// The run page's More menu closes on a click anywhere outside it, like every menu people know.
document.addEventListener('click', (e) => {
  if (state.ai.menu && !(e.target instanceof Element && e.target.closest('.menu-wrap'))) {
    state.ai.menu = null;
    render();
  }
});

/* ---------------------------------------------------------------------------- derived state */

/**
 * WAS THIS SESSION OPENED BY THE PERSON SIGNED IN? (#355)
 *
 * "Your session" used to mean every live session in the ORG, so with a colleague, a CI suite or an
 * AI run holding a device the sidebar called it yours and the palette offered to release it. The
 * decision on #355: YOURS MEANS YOU OPENED IT. A session an API key opened (CI, an AI run's own key)
 * has no person and is nobody's here; it stays on Fleet → Live, which lists everything.
 *
 * By id where the API sends one (`holderId`), by email otherwise; never by "it is in my org".
 */
export function isMine(s) {
  const me = state.me?.user;
  if (!s || !me) return false;
  if (s.holderId !== undefined && s.holderId !== null) return s.holderId === me.id;
  return Boolean(s.holder && me.email && s.holder === me.email);
}

const isLiveHeld = (s) => LIVE_SESSION_STATES.has(s.state) && s.deviceId;
const endsFirst = (a, b) => (a.expiresAt ? Date.parse(a.expiresAt) : Infinity) - (b.expiresAt ? Date.parse(b.expiresAt) : Infinity);

/** The session YOU are holding that we can act through, or null. */
function heldSession() {
  return state.sessions.find((s) => isLiveHeld(s) && isMine(s)) || null;
}

/**
 * EVERY SESSION YOU ARE HOLDING, the lease that ends first leading (#338, #355).
 *
 * `heldSession` returns one, and the header, the sidebar card, the Fleet rows and the palette were
 * all drawn from it. With two devices held, the older one appeared nowhere outside Fleet → Live, and
 * its lease ran out unseen, which resets the device with whatever was on it. Everything that says
 * what you hold reads this; `heldSession` stays for the actions that need one device to act on.
 */
export function heldSessions() {
  return state.sessions.filter((s) => isLiveHeld(s) && isMine(s)).sort(endsFirst);
}

/**
 * Every live session in the ORG that somebody else holds: a colleague's, a CI run's, an AI run's.
 * Read only by the palette's admin entries, which say whose each one is and ask before acting.
 */
export function othersHeldSessions() {
  return state.sessions.filter((s) => isLiveHeld(s) && !isMine(s)).sort(endsFirst);
}

const deviceById = (id) => state.devices.find((d) => d.id === id) || null;
const appById = (id) => state.apps.find((a) => a.id === id) || null;
const queuedSessions = () => state.sessions.filter((s) => s.state === 'QUEUED');

/** Actions belonging to one session, newest first (the API already orders them that way). */
const actionsFor = (sessionId) => state.actions.filter((a) => a.sessionId === sessionId);

/**
 * The build currently on a device, as far as anything can honestly say.
 *
 * Derived from the action log rather than asserted: the newest DONE install with no later DONE
 * uninstall for the same package. If the worker never confirmed it, it is not on the device.
 */
function installedOn(sessionId) {
  const acts = actionsFor(sessionId).filter((a) => a.state === 'DONE');
  const seen = new Set();
  for (const a of acts) {
    if (seen.has(a.appId)) continue;
    seen.add(a.appId);
    // A confirmed launch is as good a proof of presence as a confirmed install; only an uninstall
    // takes a build off the device, and that is what `seen` skips past.
    if (a.kind === 'install' || a.kind === 'launch') return appById(a.appId) || { id: a.appId, packageName: short(a.appId) };
  }
  return null;
}

function lease(sess) {
  if (!sess?.expiresAt) return null;
  const ms = new Date(sess.expiresAt) - Date.now();
  const total = sess.startedAt ? new Date(sess.expiresAt) - new Date(sess.startedAt) : null;
  return { ms, pct: total > 0 ? Math.max(0, Math.min(100, (ms / total) * 100)) : null };
}

const webdriverUrl = () => `${location.origin}/wd/hub`;

/**
 * THE CLI COMMANDS THIS CONSOLE PRINTS NAME THIS FARM (#344).
 *
 * They used to say only `npx @mfarm/cli tunnel …`, which dials the CLI's built-in default control
 * plane, not the farm whose page you copied it from, and the tunnel one left out the key it cannot
 * start without. The page knows its own origin, so it says it.
 *
 * `@latest`, because npx reuses whatever copy it cached last, and a cached CLI from before a command
 * existed answers "unknown command" for a command the page just told you to run. `CLI_NEEDS` is the
 * first release that has `tunnel` and `mcp`. It is a fact about the package, so it stays true when
 * that release is published, where "not on npm yet" would quietly become a lie.
 */
export const CLI_NEEDS = '0.2.0';
export const tunnelCommand = (origin = location.origin) =>
  `MFARM_API_URL=${origin} MFARM_API_KEY=mfk_… npx @mfarm/cli@latest tunnel --name staging --allow '*.internal'`;
export const mcpCommand = (origin = location.origin) =>
  `claude mcp add mfarm --env MFARM_API_URL=${origin} --env MFARM_API_KEY=mfk_… -- npx -y @mfarm/cli@latest mcp`;
/** Said under both commands. A version check a person can run beats a promise about npm. */
const cliNeedsLine = () => h('p', { class: 'caption mt-sm' },
  `Needs @mfarm/cli ${CLI_NEEDS} or later. `, h('code', { class: 'mono', text: 'npx @mfarm/cli@latest --version' }),
  ' prints the one npm serves.');

/* ---------------------------------------------------------------------------- data */

async function refreshDevices() {
  const out = await api('/v1/devices');
  state.devices = out.devices || [];
  state.available = out.available ?? 0;
  // Devices somebody forgot (migration 069): not in the fleet, and listed so they can be restored.
  state.forgotten = out.forgotten || [];
}

async function refreshSessions() {
  state.sessions = (await api('/v1/sessions?limit=50')).sessions || [];
}

/**
 * Load the team and the key list together.
 *
 * Both screens need both: Settings shows who can mint a key, Team shows nothing without members.
 * One round trip pair on navigation is cheaper than two screens each fetching on mount.
 */
async function loadArtifacts(sessionId, { again = false } = {}) {
  const have = state.artifacts.sessionId === sessionId && state.artifacts.loaded;
  if (have && !again) return;
  // A RE-READ KEEPS WHAT IS ON SCREEN until the answer lands (#341). Blanking first would flash the
  // card to "Loading…" every five seconds while a just-released session's evidence arrives.
  if (!have) state.artifacts = { sessionId, items: [], failures: [], results: [], loaded: false };
  try {
    /**
     * The results ride along with the artifacts, because the video needs them.
     *
     * "Jump to failure" is the whole reason a recording beats a screenshot, and it needs two things
     * this screen did not have together: the recording's start instant (on the artifact's context)
     * and when the suite reported the failure (on the result). One extra round trip on a screen
     * that already makes several.
     *
     * A results request that fails must NOT cost the page its artifacts — a video with a dead
     * scrub button is worth far more than no video.
     */
    const [out, results] = await Promise.all([
      api(`/v1/sessions/${encodeURIComponent(sessionId)}/artifacts`),
      api(`/v1/sessions/${encodeURIComponent(sessionId)}/results`).catch(() => ({ results: [] })),
    ]);
    // Guard against a slower request for a session the person has already navigated away from
    // landing on top of a newer one.
    if (state.artifacts.sessionId !== sessionId) return;
    state.artifacts = {
      sessionId,
      items: out.artifacts || [],
      /**
       * EVERY RESULT IS KEPT NOW, not only the failures.
       *
       * `failures` stays because the video's jump buttons and the Failed card are about failures
       * specifically and would otherwise have to re-filter on every render. `results` is what the
       * Tests card needs: a session that ran eight tests and passed all eight used to render its
       * eight names NOWHERE — the run screen counted them and this screen showed an empty Failed
       * card, so the only place a passing test's name existed was the suite's own console output.
       */
      results: results.results || [],
      failures: (results.results || []).filter((r) => r.status === 'failed'),
      loaded: true,
    };
  } catch {
    // A failed RE-READ keeps the list it already had: the next poll tries again.
    if (!have) state.artifacts = { sessionId, items: [], failures: [], results: [], loaded: true };
  }
}

/** How long after a session ends its release capture may still be on its way. */
const EVIDENCE_SETTLE_MS = 2 * 60_000;

/**
 * Whether a session that has just ended may still be receiving its evidence (#341).
 *
 * THE CAPTURE HAPPENS AFTER THE SESSION ENDS. Release marks the session ENDED at once; the worker
 * then dumps logcat, takes a final screenshot and uploads both — about eight seconds on the lab
 * box (2026-12-04), and up to the dump's own 60-second timeout on a slow device. The page used to
 * read the evidence list once, at the moment of release, find it empty, and say "No log was
 * captured" for as long as it stayed open, while the log sat on the farm.
 *
 * Settling ends when a log has arrived or two minutes have passed. A device that never produces a
 * log (no `logcat` capability, or unreachable at release) then gets the ordinary "nothing was
 * captured" wording, two minutes late rather than wrongly at once.
 */
export function evidenceSettling(sess, now = Date.now()) {
  if (!sess?.endedAt || LIVE_SESSION_STATES.has(sess.state)) return false;
  const ended = Date.parse(sess.endedAt);
  if (!Number.isFinite(ended) || now - ended > EVIDENCE_SETTLE_MS) return false;
  const items = state.artifacts.sessionId === sess.id ? state.artifacts.items : [];
  return !items.some((a) => a.kind === 'logcat');
}

/**
 * How much of a captured log to pull for the first look.
 *
 * A SUFFIX RANGE, NOT THE WHOLE FILE. A session's logcat runs to a couple of megabytes and the
 * lines that explain a failure are almost always at the end, so the default read is the last chunk
 * — one `Range: bytes=-N` request against the blob route, which is the same range support the video
 * player needs. "Load everything" is one press away and says how big it is first.
 */
const LOG_TAIL_BYTES = 256 * 1024;

/**
 * A threadtime line with an absolute stamp, AS THE DEVICE PRINTS IT:
 * `2026-12-04 18:04:59.451 +0000  2794  2849 W Looper  : Slow dispatch took 39ms`.
 *
 * THE ZONE IS THERE, AND IT WAS NOT (#340). `logcat -v year -v UTC` prints the offset after the
 * time — copied above from a real Cuttlefish dump, Android 17 — and this pattern was written from a
 * hand-made fixture without it. No line from any Cuttlefish log ever matched: every level filter
 * showed nothing, and the card blamed the log for having no timestamps. The offset is optional so a
 * physical handset's plain `threadtime` (no year, no zone) still parses.
 *
 * NAMED FOR THE CAPTURED LOG, not for logs in general. `parseLogLine` is already imported from
 * `/live.js` for the live dock's ring buffer, and a local function of that name SHADOWS the import
 * — silently, and only the live view breaks. The first draft here did exactly that.
 */
const CAPTURED_LOG_LINE =
  /^(?:(\d{4})-)?(\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3})(?:\s+([+-]\d{4}))?\s+\d+\s+\d+\s+([VDIWEF])\s+([^:]*?):\s?([\s\S]*)$/;

/**
 * Parse one line into an instant and a level, or nulls.
 *
 * THE STAMP IS UTC BY CONSTRUCTION — the agent dumps with `-v year -v UTC` for exactly this reason.
 * Logs captured before that change carry `09-07 20:14:45.123`: no year, no zone, and no sound way
 * to line them up against a failure's UTC instant. Those parse to `at: null`, which the card reads
 * as "cannot locate" and never as zero. Guessing a year and a zone would silently show the wrong
 * fifteen seconds, which is worse than showing none.
 */
export function parseCapturedLine(line) {
  const m = CAPTURED_LOG_LINE.exec(line);
  // Not a log line at all — a stack trace continuation, a `--------- beginning of main` banner.
  // Kept and shown verbatim rather than dropped: a Java stack trace IS the answer surprisingly
  // often, and it arrives as a dozen lines none of which match this shape.
  if (!m) return { at: null, level: null, time: '', tag: '', message: line, raw: line };
  const [, year, monthDay, time, zone, level, tag, message] = m;
  /**
   * THE YEAR IS THE ONLY OPTIONAL PART, and everything else still works without it.
   *
   * The first draft required it, so a log captured before the agent started passing
   * `-v year -v UTC` matched nothing at all — losing its LEVEL and its TAG as well as its instant,
   * which meant an old log could not even be filtered to errors. Only the clock arithmetic depends
   * on the year; the filters do not, and taking them away too would have made this card useless on
   * exactly the logs somebody is most likely to be reading a fortnight from now.
   */
  // `+0530` → `+05:30`: ISO 8601 wants the colon, and `Date.parse` is only obliged to read ISO.
  // No zone means the `-v UTC` stamp of a device that does not print one, read as UTC as before.
  const offset = zone ? `${zone.slice(0, 3)}:${zone.slice(3)}` : 'Z';
  return {
    at: year ? Date.parse(`${year}-${monthDay}T${time}${offset}`) : null,
    level, time, tag: tag.trim(), message, raw: line,
  };
}

async function loadCapturedLog(sessionId, artifactId, { whole = false } = {}) {
  state.capturedLog = { ...state.capturedLog, sessionId, loading: true, error: null };
  scheduleRender();
  try {
    const res = await fetch(`/v1/artifacts/${encodeURIComponent(artifactId)}/blob`, {
      headers: whole ? {} : { range: `bytes=-${LOG_TAIL_BYTES}` },
      credentials: 'same-origin',
    });
    if (!res.ok && res.status !== 206) throw new Error(`the log could not be read (${res.status})`);
    let text = await res.text();
    // A suffix range almost always lands mid-line. Dropping the first one costs nothing and beats
    // rendering a fragment that looks like a corrupt entry.
    const partial = res.status === 206 && !whole;
    if (partial) text = text.slice(text.indexOf('\n') + 1);
    if (state.capturedLog.sessionId !== sessionId) return;
    state.capturedLog = { ...state.capturedLog, text, partial, loading: false, error: null };
  } catch (e) {
    if (state.capturedLog.sessionId !== sessionId) return;
    state.capturedLog = { ...state.capturedLog, loading: false, error: e.message || String(e) };
  }
  scheduleRender();
}

/**
 * The captured log, in the page (replacing the dead dock on an ended session).
 *
 * WHAT THIS REPLACED, because the old behaviour is the reason it exists: an ended session rendered
 * the LIVE dock — an empty pane reading `0 / 0 lines`, with level chips that filtered nothing and a
 * note pointing at the Evidence card. Meanwhile the log itself was a 2.2 MB download-only artifact.
 * There was no way to READ a log in this console for a session that had ended, which is the only
 * time anybody wants to.
 *
 * THREE THINGS NARROW IT, in the order they help:
 *
 *   the failure window   +/- 15s around what the suite reported, when both ends are known;
 *   the level            E and W are what a red run is usually explained by;
 *   a substring          because the person often knows the tag or the exception class.
 *
 * The window is DEFAULT-ON and always escapable, and it disappears entirely rather than lying when
 * the log has no absolute timestamps — see `parseCapturedLine`.
 */
const LOG_WINDOW_MS = 15_000;

function capturedLogCard(sess) {
  const logArtifact = (state.artifacts.sessionId === sess.id ? state.artifacts.items : [])
    .find((a) => a.kind === 'logcat');
  if (!logArtifact) {
    return card('Log', {}, h('p', { class: 'caption', text: evidenceSettling(sess)
      ? 'Capturing the log from the device as it is released. It appears here in a few seconds.'
      : 'No log was captured for this session — either the device could not be reached when it was '
        + 'released, or the capture has passed its retention window.' }));
  }

  const st = state.capturedLog;
  const mine = st.sessionId === sess.id;
  const failures = (state.artifacts.sessionId === sess.id && state.artifacts.failures) || [];
  const failureAt = failures.map((f) => Date.parse(f.reportedAt)).filter(Number.isFinite).sort()[0];

  if (!mine && !st.loading) {
    return card('Log', { aside: h('span', { class: 'caption', text: bytes(logArtifact.sizeBytes) }) },
      h('p', { class: 'caption mb-sm', text:
        'Captured when the device was released. The last part is loaded first, because what explains '
        + 'a failure is almost always at the end.' }),
      btn('Read the log', 'tiny', () => void loadCapturedLog(sess.id, logArtifact.id)),
    );
  }
  if (st.loading) return card('Log', {}, h('p', { class: 'caption', text: 'Reading…' }));
  if (st.error) {
    return card('Log', {}, h('p', { class: 'caption bad-text', text: st.error }),
      btn('Try again', 'tiny ghost', () => void loadCapturedLog(sess.id, logArtifact.id)));
  }

  const all = (st.text || '').split('\n').filter((l) => l.length);
  const parsed = all.map((line) => ({ line, ...parseCapturedLine(line) }));
  const locatable = Number.isFinite(failureAt) && parsed.some((p) => p.at !== null);
  const windowed = locatable && st.windowed;

  const shown = parsed.filter((p) => {
    if (windowed && p.at !== null && Math.abs(p.at - failureAt) > LOG_WINDOW_MS) return false;
    if (st.level !== 'ALL' && p.level !== st.level) return false;
    if (st.query && !p.raw.toLowerCase().includes(st.query.toLowerCase())) return false;
    return true;
  });

  // `levelchip`, the same control the live dock uses. A second visual language for the same job on
  // the same screen is how a console stops feeling like one product.
  const chip = (label, active, onclick) =>
    h('button', { class: `levelchip${active ? ' on' : ''}`, type: 'button', onclick }, label);

  return card('Log', {
    aside: h('span', { class: 'caption', text: `${shown.length} of ${all.length} lines` }),
  },
    h('div', { class: 'row tight wrap mb-sm' },
      locatable
        ? chip(windowed ? 'around the failure' : 'everything',
            windowed,
            () => { state.capturedLog = { ...st, windowed: !st.windowed }; scheduleRender(); })
        : null,
      ...['ALL', 'E', 'W', 'I', 'D'].map((lv) => chip(lv, st.level === lv,
        () => { state.capturedLog = { ...st, level: lv }; scheduleRender(); })),
      h('input', {
        // The id is what lets `render()` give the keyboard back after each letter re-draws the log.
        class: 'field mono', id: 'captured-log-query', type: 'search', placeholder: 'contains…', value: st.query,
        oninput: (e) => { state.capturedLog = { ...st, query: e.target.value }; scheduleRender(); },
      }),
    ),
    shown.length
      // `logbody tall` — the dock's 220px is right for a stream you glance at beside a live device
      // and wrong for a log you are reading: it showed ten lines of nineteen hundred.
      ? h('div', { class: 'logbody tall mono' }, shown.map((p) => h('div',
          // The dock's own four-column shape and level classes: time, level letter, tag, message.
          // Colour repeats the letter rather than replacing it, so it is never the only carrier.
          { class: `logline${p.level ? ` l${p.level}` : ''}` },
          h('span', { class: 'log-t', text: p.time }),
          h('span', { class: 'log-l', text: p.level || '' }),
          h('span', { class: 'log-g', text: p.tag }),
          h('span', { class: 'log-m', text: p.message }),
        )))
      : h('p', { class: 'caption', text: 'No lines match. Widen the level, clear the filter, or turn off the window.' }),
    h('p', { class: 'caption mt-sm', text: [
      st.partial ? `Showing the last ${bytes(LOG_TAIL_BYTES)} of ${bytes(logArtifact.sizeBytes)}.` : 'The whole log is loaded.',
      locatable ? null : 'This log has no absolute timestamps, so it cannot be lined up with the failure — it was captured before the agent started stamping the year and the zone.',
    ].filter(Boolean).join(' ') }),
    st.partial
      ? btn('Load the whole log', 'tiny ghost',
          () => void loadCapturedLog(sess.id, logArtifact.id, { whole: true }))
      : null,
  );
}

async function loadRetention() {
  if (state.retention.loaded || state.retention.saving) return;
  try {
    const r = await api('/v1/account/retention');
    state.retention = { ...state.retention, ...r, loaded: true };
  } catch {
    // A farm that predates migration 046 answers 404. The card says it is unavailable rather than
    // showing a control that cannot save — which is the failure mode this codebase calls a
    // capability claimed on a false premise.
    state.retention = { ...state.retention, loaded: true, retentionDays: null };
  }
  scheduleRender();
}

async function saveRetention(patch) {
  state.retention = { ...state.retention, saving: true };
  scheduleRender();
  try {
    const r = await api('/v1/account/retention', { method: 'PATCH', body: patch });
    state.retention = { ...state.retention, ...r, loaded: true, saving: false };
    toast('Saved', r.autoDelete
      ? `Evidence is deleted after ${r.retentionDays} day${r.retentionDays === 1 ? '' : 's'}.`
      : `Evidence is kept for ${farmLimitWords(r)}, and anything can be deleted sooner.`, 'ok');
  } catch (e) {
    state.retention = { ...state.retention, saving: false };
    toast('Could not save', e.message, 'bad');
  }
  scheduleRender();
}

/**
 * How long this org's evidence lives.
 *
 * IT USED TO BE AN ENVIRONMENT VARIABLE ON THE BOX — one number for every org, invisible from the
 * console, changeable only by whoever had SSH. A person could see "kept until 21/09/2026" on an
 * artifact and had no way to find out who decided that or to shorten it.
 *
 * ADMIN ONLY TO CHANGE, readable by anyone: shortening retention deletes other people's evidence on
 * their behalf, which is the bar `Team` already holds for removing a member.
 *
 * THE ONE THING THAT SURPRISES PEOPLE is stated on the card rather than in a tooltip: the expiry is
 * stamped when evidence is captured, so a change moves what comes next and not what is already
 * stored. A setting that silently fails to do what its name implies is worse than no setting.
 */
/**
 * "THE FARM'S LIMIT", AND NEVER "UNTIL DELETED" (#342, migration 072).
 *
 * The chip was "keep until deleted", its toast said "Evidence is kept until you delete it", and the
 * card under it said "This farm keeps evidence for at most 14 days". The server did the first, which
 * let one org's switch lift the operator's ceiling for good. Since 072 turning the sweep off keeps
 * evidence for the farm's limit, so that is what the chip, the aside and the toast now say. It is
 * still its own choice rather than a copy of the longest number: it follows the operator's ceiling
 * if that changes, and a recording keeps its own shorter limit.
 */
export function farmLimitWords(r) {
  return r?.maxDays > 0 ? `the farm’s limit, ${r.maxDays} day${r.maxDays === 1 ? '' : 's'}` : 'the farm’s limit';
}

function retentionCard(admin) {
  if (!state.retention.loaded) { void loadRetention(); }
  const r = state.retention;
  if (r.loaded && r.retentionDays === null) {
    return card('Evidence retention', {}, h('p', { class: 'caption', text:
      'This farm does not report a retention setting — it is running a build from before evidence '
      + 'retention became an org setting.' }));
  }
  if (!r.loaded) return card('Evidence retention', {}, h('p', { class: 'caption', text: 'Loading…' }));

  const choices = [1, 3, 7, 14, 30].filter((d) => !r.maxDays || d <= r.maxDays);
  return card('Evidence retention', {
    aside: h('span', { class: 'caption', text: r.autoDelete ? `${r.retentionDays} days` : farmLimitWords(r) }),
  },
    h('p', { class: 'caption mb-sm', text:
      'Logs, screenshots and recordings are deleted automatically after this long. Sessions, runs '
      + 'and their results are not touched — only the files.' }),
    h('div', { class: 'row tight wrap' },
      ...choices.map((d) => h('button', {
        class: `levelchip${r.autoDelete && r.retentionDays === d ? ' on' : ''}`,
        'aria-pressed': String(Boolean(r.autoDelete && r.retentionDays === d)),
        type: 'button', disabled: !admin || r.saving,
        onclick: () => saveRetention({ retentionDays: d, autoDelete: true }),
      }, `${d} day${d === 1 ? '' : 's'}`)),
      h('button', {
        class: `levelchip${r.autoDelete ? '' : ' on'}`,
        'aria-pressed': String(!r.autoDelete),
        type: 'button', disabled: !admin || r.saving,
        onclick: () => saveRetention({ autoDelete: false }),
      }, 'the farm’s limit'),
    ),
    h('p', { class: 'caption mt-sm', text:
      'The expiry is stamped when evidence is captured, so this applies to what comes next — it '
      + 'does not shorten what is already stored, and it cannot bring back what has gone.' }),
    r.maxDays
      ? h('p', { class: 'caption', text: `This farm keeps evidence for at most ${r.maxDays} days.` })
      : null,
    admin ? null : h('p', { class: 'caption mt-sm', text: 'Only an owner or admin can change this.' }),
  );
}

async function refreshOrg() {
  const [members, keys, security] = await Promise.all([
    api('/v1/account/members'),
    api('/v1/account/api-keys'),
    api('/v1/account/security').catch(() => ({ requireMfa: false })),
  ]);
  state.org.members = members.members || [];
  state.org.keys = keys.keys || [];
  state.org.requireMfa = Boolean(security.requireMfa);
  state.org.loaded = true;
}

/**
 * The machines behind the fleet.
 *
 * FAILS QUIETLY ON PURPOSE. Only an owner or admin may read `/v1/hosts`, and a member opening the
 * console must not be shown an error for a request they did not make — the cost segment simply does
 * not appear for them, which is the correct amount of information for somebody who cannot act on it.
 */
async function refreshHosts() {
  try {
    const out = await api('/v1/hosts');
    state.hosts = { list: out.hosts || [], rate: out.rate || null, loaded: true, failed: false };
  } catch {
    // `failed` is not decoration: an empty list from a refused request and an empty list from a
    // farm with every host stopped are different facts, and only one of them is "Hosts off".
    state.hosts = { list: [], rate: null, loaded: true, failed: true };
  }
}

/**
 * The top bar's host segment, or null when this person should not see one.
 *
 * NULL FOR ANYBODY WHO IS NOT AN OPERATOR, and null again when the hosts could not be read — saying
 * "Hosts off" because a request was refused would be a confident statement about machines nobody
 * looked at. A host with `uptimeSeconds` is powered on, which is what bills; whether anything is
 * allocated on it does not change the rate.
 */
export function hostSegment() {
  if (!isOperator() || !state.hosts.loaded || state.hosts.failed) return null;
  /**
   * THE FARM'S OWN MACHINES ONLY (D73). A laptop somebody enrolled to share a phone is not a host
   * that is "on" in the sense this segment means — nobody is paying for it by the hour — and with
   * it counted the bar read "Host on · ₹65/hr" over a farm that was switched off.
   */
  const on = state.hosts.list.filter((x) => x.kind !== 'enrolled'
    && x.uptimeSeconds !== null && x.uptimeSeconds !== undefined);
  if (!on.length) return { text: 'Hosts off', tone: '' };
  const who = on.length === 1 ? 'Host on' : `${on.length} hosts on`;
  // Each host at ITS OWN rate, summed. A host with none adds nothing; no rate at all is not a
  // zero — say the fact that is known and stop.
  const rates = on.map((x) => x.ratePerHour).filter((r) => r !== null && r !== undefined);
  const currency = state.hosts.rate?.currency || '';
  return {
    text: rates.length ? `${who} · ${currency}${Math.round(rates.reduce((a, b) => a + b, 0))}/hr` : who,
    tone: 'warn',
  };
}

/**
 * The Infrastructure Operations Center's payload.
 *
 * ON THE POLL, BUT ONLY WHILE THE PAGE IS OPEN. `GET /v1/infra/overview` runs a health probe, five
 * grouped queries and a fortnight of interval arithmetic; a console left open on the Fleet screen
 * has no business paying for that twelve times a minute. `startPoll` calls this only on `#/infra`,
 * which is also where its freshness matters — an operations page whose numbers are five seconds old
 * is the reason the page exists, and one whose numbers are five seconds old on a screen nobody is
 * looking at is waste.
 *
 * THE ERROR IS KEPT, NOT SWALLOWED. `refreshHosts` fails quietly on purpose, because a member who
 * cannot read `/v1/hosts` must not see an error for a request they did not make. This is the
 * opposite case: an operator opened this page deliberately, usually because they suspect something
 * is wrong, and "the page is blank" is the least useful answer available. A failure says so and the
 * previous numbers stay on screen, marked with when they were true.
 */
async function refreshInfra() {
  /**
   * ONE FETCH AT A TIME, and the early return is a TRAP unless every caller knows about it.
   *
   * It returns an already-resolved promise, so `refreshInfra().then(render)` re-enters `render`
   * SYNCHRONOUSLY while the real request is still in flight. `screenInfra` did exactly that on its
   * loading branch, and the result was not a slow page: it was a browser tab pinned at 100% CPU
   * with the console never painting, because render → refreshInfra → then → render never yielded.
   *
   * Found by opening the page, not by a test — `console-screens.test.ts` calls the screen functions
   * and never calls `render()`, so the cycle does not exist there. The guard is now on the CALLER
   * as well, where the re-entry actually happens.
   */
  if (state.infra.loading) return;
  state.infra.loading = true;
  try {
    const data = await api('/v1/infra/overview');
    state.infra = { data, loaded: true, error: null, fetchedAt: Date.now(), loading: false };
  } catch (e) {
    // `data` is deliberately left alone. Stale numbers with an honest banner beat an empty page.
    state.infra = { ...state.infra, loaded: true, error: e.message || String(e), loading: false };
  }
}

/**
 * The operations log, with whatever filters are set.
 *
 * ON ARRIVAL AND ON A FILTER CHANGE, never on the poll. This is an append-only table read through
 * five indexed predicates; it changes when somebody performs an operation, which is a thing they do
 * from this very page, and `runInfraOperation` refreshes it by hand at exactly that moment. Putting
 * it on the five-second tick would run the query twelve times a minute to redraw the same rows.
 */
async function refreshInfraOps() {
  if (state.infraOps.loading) return;
  state.infraOps.loading = true;
  const f = state.infraOps.filter;
  const q = new URLSearchParams();
  if (f.actor) q.set('actor', f.actor);
  if (f.action) q.set('action', f.action);
  if (f.target) { q.set('targetKind', 'host'); q.set('target', f.target); }
  if (f.outcome) q.set('outcome', f.outcome);
  if (f.from) q.set('from', f.from);
  try {
    const [log, facets] = await Promise.all([
      api(`/v1/infra/operations${q.toString() ? `?${q}` : ''}`),
      // Fetched alongside rather than once, because the set of actions and actors GROWS as
      // operations happen — a filter list loaded on first paint would never offer an action
      // somebody performed while the page was open.
      api('/v1/infra/operations/facets'),
    ]);
    state.infraOps = {
      ...state.infraOps, rows: log.operations || [], facets, loaded: true, loading: false,
    };
  } catch (e) {
    state.infraOps = { ...state.infraOps, loaded: true, loading: false, rows: [], facets: null };
    toast('Could not read the operations log', e.message, 'bad', { key: 'infra-ops' });
  }
}

/**
 * What this org actually consumed.
 *
 * NOT ON THE POLL. This is a thirty-day aggregate over an append-only table; it does not change
 * meaningfully between two five-second ticks, and putting it on the poll would run a GROUP BY over
 * a month of events twelve times a minute to redraw the same bars.
 */
async function loadUsage() {
  try {
    const out = await api('/v1/account/usage');
    state.usage = {
      byDay: out.byDay || [], total: out.usage || {}, window: out.window || null, loaded: true,
    };
  } catch {
    state.usage = { byDay: [], total: null, window: null, loaded: true };
  }
}

async function refreshApps() {
  state.apps = (await api('/v1/apps')).apps || [];
}

async function refreshActions() {
  state.actions = (await api('/v1/app-actions?limit=100')).actions || [];
}

/**
 * The Runs list, under whatever filter is on screen.
 *
 * `append` is what "Load more" passes: the same query with the cursor the last page returned.
 * Everything else — the poll, a filter change, a new search — REPLACES, because a poll that
 * appended would grow the table forever.
 */
export async function refreshRuns({ append = false } = {}) {
  const query = state.runsQuery;
  /**
   * WHICH QUESTION THIS ANSWER IS TO, so a slower one cannot land on top of a newer one.
   *
   * Found by clicking, not by a test. `refreshRuns()` is also called by the 5s poll, so a poll that
   * started BEFORE a filter was pressed finishes AFTER it and replaces the filtered rows with
   * everything — leaving the chip lit above a list that ignores it. Intermittent by construction:
   * it needs a poll in flight at the moment of the click, which is a one-in-five chance at a 5s
   * interval and never in a test that awaits its own call.
   *
   * `loadRunDetail` guards the same shape for the same reason, and its comment says so.
   */
  const gen = ++query.gen;
  const params = new URLSearchParams({ limit: '50' });
  if (query.q) params.set('q', query.q);
  if (query.status) params.set('status', query.status);
  if (append && query.cursor) params.set('cursor', query.cursor);

  /**
   * A POLL MUST NOT THROW AWAY PAGES SOMEBODY LOADED. `refreshRuns()` with no arguments runs every
   * five seconds, and a plain re-fetch of the first page would silently collapse a reader from
   * three pages back to one — while they were looking at it. So a replacing fetch asks for as many
   * rows as are already on screen, rounded up to the page size and capped at the API's own ceiling.
   */
  if (!append && state.runs.length > 50) {
    params.set('limit', String(Math.min(200, Math.ceil(state.runs.length / 50) * 50)));
  }

  const out = await api(`/v1/runs?${params}`);
  // A newer request has been made since this one left; its answer is the current one.
  if (gen !== state.runsQuery.gen) return;

  const page = out.runs || [];
  state.runs = append ? [...state.runs, ...page] : page;
  state.runsQuery.cursor = out.nextCursor;
  state.runsQuery.more = Boolean(out.nextCursor);
}

/**
 * One run and its sessions.
 *
 * Fetched on navigation rather than folded into the 5s poll: a run's session list is bounded by the
 * suite that made it, not by the fleet, and re-fetching every run anyone has ever opened would grow
 * the poll without bound. The stale check guards the case a person clicks through three runs
 * quickly — a slower request for the first must not land on top of the third.
 */
/**
 * One device's quarantine history.
 *
 * Fetched on navigation rather than folded into the 5s poll, exactly like `loadRunDetail`: this is
 * an append-only log that changes when a person does something, and re-fetching it for every device
 * anyone has ever opened would grow the poll for no new information. The stale check guards a
 * person clicking through several devices quickly.
 */
async function loadQuarantineLog(id) {
  if (state.quarantineLog?.id !== id) state.quarantineLog = { id, events: [], loaded: false };
  try {
    const out = await api(`/v1/devices/${encodeURIComponent(id)}/quarantine-log`);
    if (state.quarantineLog?.id !== id) return;
    state.quarantineLog = { id, events: out.events || [], loaded: true };
  } catch {
    // Loaded with nothing rather than left spinning. The card says "no history" and the device's
    // own state — which the poll already has — is still on screen; a failed audit read must not
    // hide the quarantine reason next to it.
    if (state.quarantineLog?.id === id) state.quarantineLog = { id, events: [], loaded: true };
  }
}

/**
 * One device, read from the endpoint that knows the most about it.
 *
 * Same shape and same reasoning as `loadQuarantineLog` above, including the stale check: a person
 * clicking through three quarantined devices must not have the first one's answer land on the
 * third one's screen.
 */
async function loadDevice(id) {
  if (state.deviceDetail?.id !== id) state.deviceDetail = { id, device: null, loaded: false };
  try {
    const out = await api(`/v1/devices/${encodeURIComponent(id)}`);
    if (state.deviceDetail?.id !== id) return;
    // `fetchedAt` so the poll can re-read a page left open (#331), as it does a cockpit's session.
    state.deviceDetail = { id, device: out.device || null, loaded: true, fetchedAt: Date.now() };
  } catch {
    // Loaded with nothing, and the screen falls back to the poll's row. A failed detail read costs
    // the four fields only this endpoint carries; it must not blank a page that can already say
    // what the device is and why it is out of the pool.
    if (state.deviceDetail?.id === id) state.deviceDetail = { id, device: null, loaded: true, fetchedAt: Date.now() };
  }
}

/**
 * A run, its sessions, its failures, what the farm saw, and what happened when.
 *
 * `failures` AND `incidents` WERE BEING DROPPED HERE, and the screen has rendered neither since
 * they were built. `GET /v1/runs/:id` has always returned both; this function spread `run` and
 * `sessions` and nothing else, so `d.failures?.length` was `undefined?.length` on every run ever
 * opened. The optional chaining is what made it invisible — the cards did not error, they simply
 * never appeared, and the screen looked finished.
 *
 * The Failures card's own comment calls itself "the whole payoff of runs plus outcomes". It was
 * dead code. This is the same shape as the console defect register's recurring lesson: a thing that
 * is shipped, correct, and never reached looks exactly like a thing that works.
 *
 * The timeline is fetched ALONGSIDE rather than inside: it is a separate endpoint for a reason —
 * a run page is opened for every run and a timeline can be hundreds of rows — but both land in one
 * state write so the screen cannot render half of itself.
 */
export async function loadRunDetail(id) {
  if (state.runDetail?.id !== id) {
    state.runDetail = { id, run: null, sessions: [], failures: [], incidents: [], events: [], loaded: false };
  }
  try {
    const [out, tl] = await Promise.all([
      api(`/v1/runs/${encodeURIComponent(id)}`),
      // A timeline that fails must not cost the page its failures. Caught here rather than in the
      // outer catch, which would blank everything over a secondary fetch.
      api(`/v1/runs/${encodeURIComponent(id)}/timeline?limit=300`).catch(() => ({ events: [] })),
    ]);
    if (state.runDetail?.id !== id) return;
    state.runDetail = {
      id,
      run: out.run,
      sessions: out.sessions || [],
      failures: out.failures || [],
      incidents: out.incidents || [],
      events: tl.events || [],
      loaded: true,
    };
  } catch {
    if (state.runDetail?.id !== id) return;
    state.runDetail = { id, run: null, sessions: [], failures: [], incidents: [], events: [], loaded: true };
  }
}

/**
 * The held session's detail, which is the ONLY source of `expiresAt` and the data-plane
 * coordinates — the list endpoint deliberately returns neither.
 *
 * Throttled to 10s rather than folded into the 5s poll because this endpoint MINTS a session token
 * on every call. Doing that twice a minute to drive a countdown is reasonable; doing it twelve
 * times a minute to drive the same countdown is issuing credentials to animate a clock. The 1s tick
 * counts down locally from `expiresAt` in between.
 */
async function refreshHeld(force = false) {
  const held = heldSession();
  if (!held) { state.held = null; return; }
  if (!force && state.held?.id === held.id && Date.now() - state.heldFetchedAt < 10_000) return;
  try {
    const out = await api(`/v1/sessions/${encodeURIComponent(held.id)}`);
    state.held = { ...out.session, dataPlane: out.dataPlane || null };
    state.heldFetchedAt = Date.now();
  } catch {
    /* The list still renders; a failed detail must not blank the page. */
  }
}

async function refreshAll() {
  await Promise.all([refreshDevices(), refreshSessions(), refreshApps(), refreshActions(), refreshRuns(), refreshHosts()]);
  await refreshHeld();
  // When the data on screen was last known to be true. The API-loss toast reads it to say how
  // stale the page is, which is the only thing that makes "the connection is down" actionable.
  state.lastGoodAt = Date.now();
}

/**
 * Whether this person may operate the fleet (migration 053, ADR-0038).
 *
 * SEPARATE FROM `isOrgAdmin`, and deliberately not built on it. They are the same three people on
 * this farm today and they are different questions: a role is per-org, and operating the machines
 * is farm-wide. Folding one into the other here is precisely the mistake the server refuses to
 * make — see `requireOperator`.
 *
 * A RENDERING DECISION ONLY. Every `/v1/infra` route re-checks, so nothing here grants anything.
 */
function isOperator() { return state.me?.operator === true; }

/**
 * The Infrastructure nav item, and the dot on it.
 *
 * THE DOT IS THE TOP BAR'S BURN SEGMENT, RELOCATED — see `renderChrome`. It appears for exactly two
 * conditions, and both are things somebody should walk over to a keyboard about:
 *
 *   a host is powered on. Not "a host is expensive" — POWERED ON, because on this farm ready is the
 *   expensive state and the whole lesson of 2026-09-11 is that a healthy-looking fleet is what
 *   twenty idle hours look like. Amber, because a running farm is normal and this is a reminder;
 *
 *   something is degraded or down. Red, and it wins over amber, because "the farm is broken" and
 *   "the farm is costing money" are not the same errand.
 *
 * NOTHING IS SHOWN WHILE THE PAGE HAS NEVER LOADED. An absent dot must mean "nothing to report",
 * so a console that has not yet fetched the payload shows no dot rather than a green one — the same
 * rule the four freshness values follow on the page itself.
 */
function paintInfraAlert() {
  const item = $('nav-infra');
  if (!item) return;
  item.hidden = !isOperator();
  const dot = $('nav-infra-alert');
  if (!dot) return;

  const data = state.infra.data;
  if (!isOperator() || !data) { dot.hidden = true; return; }

  const health = data.health?.overall;
  const burning = (data.hosts || []).filter((h) => h.power === 'running').length;

  if (health === 'down' || health === 'degraded') {
    dot.className = 'nav-alert bad';
    dot.title = `Infrastructure ${health}. ${(data.health.components || [])
      .filter((c) => c.status === 'down' || c.status === 'degraded')
      .map((c) => `${c.label}: ${c.detail}`).join(' · ')}`;
    dot.hidden = false;
    return;
  }
  if (burning > 0) {
    const cost = data.cost?.runningPerHour;
    const cur = data.cost?.rate?.currency || '';
    dot.className = 'nav-alert warn';
    dot.title = `${burning} host${burning === 1 ? '' : 's'} powered on`
      + (cost === null || cost === undefined ? '' : `, burning ~${cur}${cost}/hour`)
      + ' whether or not anything is allocated.';
    dot.hidden = false;
    return;
  }
  dot.hidden = true;
}

/**
 * Tell the chrome when content has scrolled under it.
 *
 * BOUND ONCE, TO THE PANE, not re-bound on every render — `render()` replaces the contents of
 * `.main` and not the element itself, so a listener added per render would accumulate one per
 * navigation and run hundreds of times per scroll by the end of a session.
 *
 * `passive` because this only reads: a scroll listener that the browser must wait for before
 * painting is how a smooth pane becomes a stuttering one.
 */
let syncScrollShadow = () => {};

function watchScrollShadow() {
  const main = document.querySelector('.main');
  const bar = document.querySelector('.topbar');
  if (!main || !bar) return;
  const sync = () => bar.classList.toggle('scrolled', main.scrollTop > 2);
  main.addEventListener('scroll', sync, { passive: true });
  syncScrollShadow = sync;
  // Navigation resets the pane to the top, and the class has to follow it there — otherwise the
  // hairline outlives the content that justified it.
  sync();
}

/* ---------------------------------------------------------------------------- router */

const ROUTES = new Set(['fleet', 'devices', 'apps', 'sessions', 'runs', 'ai', 'queue', 'health', 'launch', 'agents', 'tunnels', 'team', 'audit', 'settings', 'infra']);

/**
 * THE OLD ROUTES ARE NOT DELETED, THEY ARE LENSES.
 *
 * `#/devices`, `#/sessions` and `#/queue` were three pages answering one question, and the Fleet
 * surface merges them — but a bookmark, a `G` shortcut, a link in somebody's runbook and eight
 * months of muscle memory all still point at the old names. Each lands on the lens that used to be
 * that page, so nothing a current user knows stops working. That is also why the lens lives in the
 * URL rather than in component state: a lens you cannot link to is a tab, not a route.
 *
 * `#/devices/<id>` is untouched. Device detail is a different job — the operator's page — and it
 * was never one of the three.
 */
const LENS_FOR_ROUTE = { devices: 'capacity', sessions: 'live', queue: 'waiting' };

/**
 * A hash to a route. EXPORTED AND TAKES ITS INPUT, rather than reading `location` — the redirect
 * table below is the promise that makes merging three routes into one safe for anybody with a
 * bookmark, and a promise nothing can test is a promise somebody tidies away.
 */
export function parseHash(hash = location.hash) {
  /**
   * A QUERY ON A HASH ROUTE IS AN INTENT, NEVER PART OF THE ADDRESS.
   *
   * `#/sessions/<id>?watch=<resultId>` is the same page as `#/sessions/<id>` — it says what to do
   * on arrival (seek the recording to that failure), not where to go. Stripped here so every
   * existing comparison against `id` keeps working; a screen that does not read `intent` behaves
   * exactly as it did, which is what makes an older tab safe after a deploy.
   */
  const full = String(hash || '').replace(/^#\/?/, '');
  const q = full.indexOf('?');
  const raw = q === -1 ? full : full.slice(0, q);
  const intent = q === -1 ? {} : Object.fromEntries(new URLSearchParams(full.slice(q + 1)));
  const [name, id] = raw.split('/');
  if (name === 'devices' && id) return { name: 'device', id };
  if (name === 'sessions' && id) return { name: 'cockpit', id, intent };
  // `#/fleet/<lens>`; a bare `#/fleet` is capacity.
  if (name === 'fleet') return { name: 'fleet', id: null, lens: LENSES.some(([k]) => k === id) ? id : 'capacity' };
  /**
   * `#/infra/<section>`; a bare `#/infra` is the overview.
   *
   * THE SECTION IS IN THE URL rather than in component state, for the reason the Fleet lenses are:
   * a section you cannot link to is a tab, not a route. An operator pasting "the cost page" into a
   * message during an incident is the whole point.
   */
  if (name === 'infra') {
    return { name: 'infra', id: null, lens: INFRA_SECTIONS.some(([k]) => k === id) ? id : 'overview' };
  }
  // The three merged routes, each arriving on the lens it used to be.
  if (LENS_FOR_ROUTE[name] && !id) return { name: 'fleet', id: null, lens: LENS_FOR_ROUTE[name] };
  // `#/runs/<id>` takes either half of a run's identity — the uuid, or the name the suite gave it.
  // The API resolves both, so a person can paste a CI build number straight into the URL.
  if (name === 'runs' && id) return { name: 'run', id: decodeURIComponent(id) };
  // The list's filter rides in the query (#345); see `syncRunsFilter`.
  if (name === 'runs') return { name: 'runs', id: null, intent };
  // `#/launch` picks; `#/launch/<sessionId>` watches one come up. The session id is in the URL so
  // that a reload mid-bring-up rejoins the same session rather than allocating a second device.
  if (name === 'launch' && id) return { name: 'launching', id };
  /**
   * `#/ai` is the list, `#/ai/new` the form, `#/ai/tests` the saved tests and `#/ai/secrets` the
   * org's secrets (2026-09-27); `#/ai/<id>` is one run. The list's filters ride in the query —
   * `#/ai?status=failed&q=login` — see `aiListFilter`. None of these can be a run: a run's id is a uuid.
   */
  if (name === 'ai') {
    if (id === 'new' || id === 'explore' || id === 'tests' || id === 'secrets' || id === 'personas' || id === 'missions' || id === 'approvals') return { name: 'ai', id: null, lens: id, intent };
    if (id) return { name: 'airun', id, intent };
    return { name: 'ai', id: null, lens: 'runs', intent };
  }
  return { name: ROUTES.has(name) ? name : 'fleet', id: null, lens: 'capacity' };
}

/**
 * Set the route AND the lens it implies, together.
 *
 * Two call sites parse the hash — `boot()` on a cold load and the `hashchange` listener afterwards
 * — and `hashchange` does not fire on load. Assigning them separately meant a cold load of
 * `#/fleet/catalogue` rendered capacity, because only one of the two places knew about the lens.
 * One function, so they cannot drift.
 */
function setRoute() {
  state.route = parseHash();
  state.lens = state.route.lens || null;
  // The AI list's address WITH its filters, so every way back to it — the run page's Back, the
  // Runs tab, Esc — returns to the list as it was left rather than to an unfiltered one.
  if (state.route.name === 'ai' && state.route.lens === 'runs') state.ai.listHash = location.hash || '#/ai';
  if (state.route.name === 'runs' && syncRunsFilter(state.route.intent)) {
    void refreshRuns().then(render).catch(() => {});
  }
  return state.route;
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

/**
 * A NEW SCREEN STARTS AT THE TOP.
 *
 * With the document scrolling, the browser did this for free on every hash change. Now that
 * `.main` is the scroller, arriving at a screen from halfway down a long one left the new screen
 * scrolled — so opening a session from the bottom of Runs showed its middle. `scrollTop = 0`
 * rather than `scrollTo({behavior:'smooth'})`: this is a navigation, not a movement within a page,
 * and animating it makes the new screen appear to slide out from under the old one.
 */
function resetScroll() {
  const main = document.querySelector('.main');
  if (main) main.scrollTop = 0;
  syncScrollShadow();
}

/**
 * THE FETCHES A ROUTE NEEDS BEFORE IT CAN DRAW ITSELF.
 *
 * ONE FUNCTION, because there are two callers — `boot()` on a cold load and the `hashchange`
 * listener afterwards — and `hashchange` DOES NOT FIRE ON LOAD. Keeping the list in both places
 * means a route added to one and not the other works when you click to it and is empty when you
 * open its URL, which is the half nobody exercises by hand.
 *
 * That is not hypothetical: `device` was in the listener and missing from `boot`, so the device
 * screen's quarantine history said "Loading…" forever for anybody who opened a device link, hit
 * refresh, or came back to a bookmark — every path except clicking through from the Fleet. It
 * shipped that way and no test could see it, because the console tests render a screen from state
 * they seeded themselves and never ask who was supposed to fill it.
 *
 * Returns a promise, so a caller can await it before the first paint (a cold load, where the
 * alternative is a flash of empty state) or let it land on a later render (a navigation, where the
 * screen already has the poll's data to draw).
 *
 * EXPORTED so a test can assert what a route asks for. The defect this replaces was not a wrong
 * request — it was an ABSENT one, and no assertion about a rendered screen can see that: the tests
 * seed the state a screen draws from, which is exactly the work this function does.
 */
export function loadForRoute() {
  const { name, id } = state.route;
  if (name === 'cockpit') return loadSessionDetail(id);
  if (name === 'run') return loadRunDetail(id);
  // Two reads for one screen, deliberately: the device row and its audit log are different
  // endpoints with different lifetimes, and the screen renders correctly with either one missing.
  if (name === 'device') return Promise.all([loadDevice(id), loadQuarantineLog(id)]);
  // Health carries the usage card. Fetched on arrival rather than on the poll, because it is a
  // thirty-day aggregate that does not change between five-second ticks.
  if (name === 'health') return loadUsage();
  /**
   * Tunnels, on arrival rather than on the poll (migration 052). The list changes when somebody
   * starts or stops a client, not every five seconds, and polling it would spend a request per tick
   * on a screen that is usually not open.
   *
   * Fetched HERE as well as from the screen's own render, because `hashchange` is not the only way
   * to arrive: `boot()` calls this too, so a person who bookmarked `#/tunnels` or refreshed the
   * page gets data rather than "Loading…" forever. That exact omission was a real defect on the
   * device screen — see `a route fetches what its screen needs` in `console-screens.test.ts`.
   */
  if (name === 'tunnels') return loadTunnels();
  // AI testing, on arrival for the tunnels reason above. The app list feeds the build picker.
  if (name === 'ai') return Promise.all([loadAiRuns(), loadAiPricing(), loadAiTests(), loadAiReadiness(), refreshApps().catch(() => {})]);
  if (name === 'airun') {
    // `#/ai/<run>?step=7` opens on that step: a finding links to the step that saw it (E2.5).
    const step = Number(state.route.intent?.step);
    state.ai.stepN = Number.isInteger(step) && step > 0 ? step : null;
    return Promise.all([loadAiRun(id), state.ai.loaded ? null : loadAiRuns()]);
  }
  /**
   * Infrastructure, on arrival as well as on the poll — and here for the reason the tunnels line
   * above spells out: `hashchange` is not the only way to arrive. `boot()` calls this too, so
   * somebody who bookmarked `#/infra/usage` or refreshed during an incident gets the page rather
   * than a skeleton that only fills on the next poll tick.
   *
   * The screen fetches too, on its first paint. Both exist deliberately: this one covers arrival,
   * that one covers a render that happens before this promise settles.
   */
  if (name === 'infra') {
    // The stream is opened here and nowhere else, so there is exactly one place that can leave one
    // running. `go()` closes it on the way out — see the hashchange handler.
    openInfraStream();
    // The cloud estate only when that section is the one being opened: four cloud API calls are not
    // something to spend on somebody glancing at the overview.
    return state.lens === 'cloud'
      ? Promise.all([refreshInfra(), refreshInfraCloud()])
      : refreshInfra();
  }
  return Promise.resolve();
}

/**
 * BACK KEEPS YOUR PLACE (2026-09-27, proposal 1). A list left for one of its items is scrolled back to
 * where it was on the way back. It used to open at the top — above the form and the saved tests, on
 * the AI page — so reading five failures meant finding your place five times.
 *
 * Only list → item → the same list. Anything else is a new screen, and a new screen starts at the top.
 */
const LIST_OF = { airun: 'ai', run: 'runs' };
const listScroll = new Map();
const listKey = (route) => `${route.name}:${route.lens || ''}`;

window.addEventListener('hashchange', () => {
  const previous = state.route;
  const scroller = document.querySelector('.main');
  if (scroller && Object.values(LIST_OF).includes(previous.name)) listScroll.set(listKey(previous), scroller.scrollTop);
  setRoute();
  state.action = null;
  state.ai.menu = null;
  if (state.route.name !== 'airun' || state.route.id !== previous.id) state.ai.panel = null;
  closeOverlays();
  // Leaving the cockpit — or opening a DIFFERENT session's cockpit — closes the socket and the peer
  // connection. Without this a person who clicks through three sessions is relaying three video
  // streams, and on the TURN path that is billed egress for two screens nobody is looking at.
  if (previous.name === 'cockpit' && (state.route.name !== 'cockpit' || state.route.id !== previous.id)) {
    closeLive();
  }
  /**
   * Leaving Infrastructure closes its event stream, for the same reason the cockpit closes its
   * socket: an open stream is a connection AND a payload recomputed every two seconds — a database
   * probe, five grouped queries and a fortnight of interval arithmetic — for a page nobody is
   * looking at. Moving BETWEEN its sections keeps the one stream, which is why the check is on the
   * route name and not on the lens.
   */
  if (previous.name === 'infra' && state.route.name !== 'infra') closeInfraStream();
  render();
  // A new screen starts at the top — see `resetScroll` — unless this is the way back to a list. After
  // `render()`, because it is the render that replaces the content whose height the scroll position
  // was relative to; and again once the route's data lands, if the first paint was too short to hold it.
  const back = LIST_OF[previous.name] === state.route.name ? listScroll.get(listKey(state.route)) : undefined;
  if (back === undefined) resetScroll();
  else if (scroller) { scroller.scrollTop = back; syncScrollShadow(); }
  loadForRoute().then(() => {
    render();
    if (back !== undefined && scroller && scroller.scrollTop < back) scroller.scrollTop = back;
  });
  if (state.route.name === 'launching') watchBringup(state.route.id);
});

for (const item of document.querySelectorAll('.navitem')) {
  item.addEventListener('click', () => go(`#/${item.dataset.route}`));
}

/* ---------------------------------------------------------------------------- chrome render */

/**
 * Fill every `data-icon` slot in the static markup with its Lucide glyph.
 *
 * ONCE, AT BOOT, not on every render. These nodes are in `index.html` rather than built by `h()`,
 * so they survive every re-render — which means painting them repeatedly would be pure allocation
 * for a tree that never changes. `renderChrome` runs on every poll; this does not.
 *
 * The markup names the icon and this draws it, rather than the HTML carrying ten inline `<svg>`
 * blocks. That is not a style preference: an external sprite referenced by `<use>` is a fetch, and
 * this console's CSP is `default-src 'none'`.
 */
function paintNavIcons() {
  for (const slot of document.querySelectorAll('[data-icon]')) {
    slot.replaceChildren(icon(slot.dataset.icon, Number(slot.dataset.iconSize) || 16));
  }
}

/**
 * "20h 48m", "3m", "2d 4h" — a length of time at a glance.
 *
 * SEPARATE FROM `duration()`, which renders mm:ss for a session that ran for ninety seconds. A host
 * that has been up for most of a day rendered as `1248:36` is a number nobody reads as alarming.
 */
function compactDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  /**
   * SECONDS UNDER A MINUTE, rather than "0m".
   *
   * This was minute-resolution because its first caller was the header's burn segment, where a host
   * that has been on for twenty hours does not need seconds. The Infrastructure page put it next to
   * a HEARTBEAT AGE, where the whole question is whether a beat landed in the last few seconds —
   * and "beat 0m ago" beside an alert reading "Last heartbeat 53s ago" is the page contradicting
   * itself on the one number it exists to be trusted about.
   */
  if (m) return `${m}m`;
  return `${Math.round(seconds)}s`;
}

function renderChrome() {
  const held = heldSession();
  // The Audit log is an owner's or admin's page; a member is not shown a door to a 403 (ADR-0072).
  if ($('nav-audit')) $('nav-audit').hidden = !isOrgAdmin();

  /**
   * THE MOST-READ ELEMENT IN THE CONSOLE, and it used to be written in the shortest possible form
   * rather than the clearest: `4/4 ready · Queue 0 · Holding fake-2`.
   *
   * Three problems, one per segment. `4/4` is a fraction with no units, so it is only legible to
   * somebody who already knows what is being counted. `Queue 0` makes the reader translate a zero
   * into "nobody is waiting" every time they glance at it, which is the work a label is supposed
   * to do for them. And `fake-2` is a host-local id — the name of a slot on a machine, not the
   * name of the device somebody is holding.
   */
  $('fs-devices').textContent = `${state.available} of ${state.devices.length}`;
  $('fs-dot').className = `dot ${state.available > 0 ? 'ok' : 'warn'} live`;

  const waiting = queuedSessions().length;
  $('fs-queue').textContent = waiting === 0 ? 'nobody waiting'
    : waiting === 1 ? '1 waiting'
      : `${waiting} waiting`;

  /**
   * THE MACHINES, FOR OPERATORS ONLY — see `hostSegment` (ADR-0041, amending ADR-0038).
   *
   * The Infrastructure nav dot stays: it is the way to ACT on this. The segment is the one fact an
   * operator looking at a session needs without going there — a host is on and what it costs.
   */
  const hostSeg = hostSegment();
  $('fs-host').hidden = !hostSeg;
  if (hostSeg) {
    $('fs-host').textContent = hostSeg.text;
    $('fs-host').className = `seg seg-host ${hostSeg.tone}`.trim();
  }
  paintInfraAlert();

  // The one place that already resolved the name correctly, now through the shared helper so it
  // cannot drift from the six that did not. With more than one held it says how many (#338).
  const holding = heldSessions();
  $('fs-held').textContent = holding.length > 1 ? `${holding.length} devices`
    : held ? deviceLabel(held) : 'nothing';
  $('fs-holding').hidden = !held;

  // Nav highlight, drawn and said; see `markNavCurrent`.
  markNavCurrent(document.querySelectorAll('.navitem'), state.route.name);

  // The sidebar session card, and its collapsed 38px stand-in.
  const sideCard = $('sessioncard');
  const stub = $('sessionstub');
  sideCard.hidden = !held;
  stub.hidden = !held;
  if (holding.length > 1) {
    // Several: how many, and the lease that ends first, because that is the one about to be lost.
    // Open goes to Fleet → Live, which lists each with its own countdown (#338).
    const first = holding[0];
    const l = lease(first);
    const text = l ? `${deviceLabel(first)}'s lease ends first, in ${clock(l.ms)}` : `${holding.length} sessions live`;
    $('sc-title').textContent = 'Your sessions';
    $('sc-device').textContent = `${holding.length} devices`;
    $('sc-lease').textContent = text;
    $('sc-open').textContent = 'See them all';
    stub.title = `${holding.length} devices · ${text}`;
  } else if (held) {
    $('sc-title').textContent = 'Your session';
    $('sc-device').textContent = deviceLabel(held);
    const l = lease(state.held?.id === held.id ? state.held : null);
    const text = l ? `lease ${clock(l.ms)} left` : `${(SESSION_STATE[held.state]?.label || held.state).toLowerCase()}`;
    $('sc-lease').textContent = text;
    $('sc-open').textContent = 'Open cockpit';
    stub.title = `${deviceLabel(held)} · ${text}`;
  }
}

/** Where the sidebar card's button goes: the one cockpit, or Fleet → Live when there are several. */
function openHeld() {
  const holding = heldSessions();
  if (holding.length > 1) go('#/fleet/live');
  else if (holding.length === 1) go(`#/sessions/${holding[0].id}`);
}

$('sc-open').addEventListener('click', openHeld);
$('sessionstub').addEventListener('click', openHeld);
$('farmstat').addEventListener('click', () => go('#/health'));
/** Skip link (#364): straight to the page, past the top bar and the ten nav buttons. */
$('skiplink').addEventListener('click', () => $('main').focus());
/**
 * THE HOST SEGMENT GOES WHERE ITS FACT CAN BE ACTED ON. The whole pill opened Farm health, so the one
 * segment that names a machine — "Hosts off" — sent an operator to a page with no Start button on it
 * (2026-09-15 walkthrough). Stopped here so the pill's own handler does not run as well.
 */
$('fs-host').addEventListener('click', (e) => { e.stopPropagation(); go('#/infra/hosts'); });
$('fs-host').title = 'Open Infrastructure › Hosts';

$('navtoggle').addEventListener('click', () => {
  const icons = root.dataset.nav === 'icons';
  root.dataset.nav = icons ? 'labels' : 'icons';
  try { localStorage.setItem('mf-nav', root.dataset.nav); } catch { /* private mode; not important */ }
  setNavToggleIcon(root.dataset.nav === 'icons');
});

/* ============================================================ appearance (document 01, stage 8) ==
 *
 * THREE STATES, NOT TWO. "Dark" and "light" are choices; "system" is the ABSENCE of one, and it is
 * the only one that can keep following an OS that changes at sunset. A two-way toggle silently
 * converts "I have not decided" into a decision on first click and there is then no way back —
 * which is the thing people notice a week later and cannot explain.
 *
 * The stored value is the CHOICE, never the resolved theme. Persisting "dark" for somebody on
 * system-dark would freeze them there when their OS flips.
 */
const THEMES = ['system', 'dark', 'light'];

function themeChoice() {
  try {
    const v = localStorage.getItem('mf-theme');
    return THEMES.includes(v) ? v : 'system';
  } catch {
    // A browser with site data blocked THROWS on read rather than returning null, and the console
    // must still render for that viewer — they simply get the OS's answer every time.
    return 'system';
  }
}

/** Resolve a choice against the OS, and write it where CSS can see it. */
function applyTheme(choice) {
  const dark = choice === 'dark'
    || (choice === 'system' && !window.matchMedia?.('(prefers-color-scheme: light)').matches);
  root.dataset.theme = dark ? 'dark' : 'light';
}

function setTheme(choice) {
  try { localStorage.setItem('mf-theme', choice); } catch { /* private mode; the OS still decides */ }
  applyTheme(choice);
  render();
}

/**
 * FOLLOW THE OS WHILE "SYSTEM" IS THE CHOICE, and stop the moment it is not.
 *
 * Without this the console picks the OS theme once at boot and then ignores it, so a desk that
 * goes dark at sunset leaves a bright console open until the next reload — the one moment the
 * setting exists for.
 */
window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
  if (themeChoice() === 'system') applyTheme('system');
});

/**
 * The collapse chevron, which points the way the rail will go.
 *
 * A helper rather than two call sites, because the OTHER call site runs before first paint from a
 * restored preference — and the two used to disagree: the boot path wrote a raw `»` character into
 * the span while the click path wrote `«`, so a console restored into the collapsed state showed
 * the toggle for expanding it drawn as the toggle for collapsing it.
 */
/**
 * THE COLLAPSED SIDEBAR STILL NAMES EVERY BUTTON (#345). Collapsing hides each `.txt` with
 * `display: none`, which takes it out of the accessibility tree too, so every nav button became an
 * unnamed icon to a screen reader and a mystery to a mouse. Each gets its label as `aria-label`
 * always, and as a tooltip only while collapsed, where it is the only way to read it.
 */
/**
 * Light the nav item for this route, and SAY it (#364): `aria-current="page"` on that one and on no
 * other. The highlight alone told a screen reader nothing about where it was. Detail routes light
 * their parent rather than nothing; `device` and `cockpit` belong to Fleet now, because the three
 * pages they came from are lenses on it. Takes its items so a test can hand it the buttons.
 */
export function markNavCurrent(items, routeName) {
  const parent = { device: 'fleet', cockpit: 'fleet', run: 'runs', launching: 'launch', airun: 'ai' }[routeName] || routeName;
  for (const item of items) {
    const on = item.dataset.route === parent;
    item.classList.toggle('is-active', on);
    if (on) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
}

export function labelNavItems(collapsed, items = document.querySelectorAll('.navitem')) {
  // The item's own children, by class: the label and shortcut are direct children in index.html.
  const part = (item, cls) => Array.from(item.children).find((c) => c.classList?.contains(cls))?.textContent?.trim();
  for (const item of items) {
    const label = part(item, 'txt') || item.dataset.route || '';
    const keys = part(item, 'sc');
    item.setAttribute('aria-label', label);
    item.title = collapsed ? (keys ? `${label} (${keys})` : label) : '';
  }
  const toggle = $('navtoggle');
  toggle.setAttribute('aria-label', collapsed ? 'Expand the sidebar' : 'Collapse the sidebar');
  if (collapsed) toggle.title = 'Expand the sidebar'; else toggle.title = '';
}

function setNavToggleIcon(collapsed) {
  labelNavItems(collapsed);
  const slot = $('navtoggle').querySelector('[data-icon]');
  if (!slot) return;
  slot.dataset.icon = collapsed ? 'expand' : 'collapse';
  slot.replaceChildren(icon(slot.dataset.icon, 16));
}

/* ---------------------------------------------------------------------------- page header */

/**
 * `subNode` is for a subtitle that has to be MARKED UP rather than said flatly — the Fleet's
 * headline sets its waiting clause apart, because the half that changes what you do next should not
 * read like the half that does not. Every other screen passes a plain `sub` and gets a plain
 * paragraph; a screen may pass one or the other, never both.
 */
function pageHead(crumbs, title, sub, actions, subNode) {
  return h('div', null,
    crumbs?.length ? h('p', { class: 'crumb' }, crumbs.map((c, i) => [
      i ? ' / ' : null,
      c.to ? h('button', { type: 'button', text: c.label, onclick: () => go(c.to) }) : c.label,
    ])) : null,
    h('div', { class: 'page-head' },
      h('h1', { class: 'page-title', text: title }),
      subNode || (sub ? h('p', { class: 'page-sub', text: sub }) : null),
      actions ? [h('span', { class: 'spacer' }), actions] : null,
    ),
  );
}

/* ---------------------------------------------------------------------------- actions */

/**
 * Allocate a device.
 *
 * `POST /v1/sessions` names a REGION, PLATFORM and TIER — the allocator chooses which device,
 * atomically. There is no field for "this one", so the button says what it does and the toast names
 * what was actually given. A "reserve this device" button would be describing a feature the control
 * plane does not have.
 */
/**
 * Start a session on the class of device the button names.
 *
 * `matchProfile` IS WHAT MAKES THE LABEL TRUE. Until migration 037 this sent region, platform and
 * tier and nothing else, while the button said "Start MFARM X1 Pro" — and the allocator has never
 * matched on profile, so on a farm whose devices share a tier that button could hand you an X1, or
 * an unprofiled 720x1280 device, and say nothing about it. The old label named the tier and was at
 * least accurate; naming the device without constraining the allocation was a promise the control
 * plane could not keep.
 *
 * `d.profile` is UNDEFINED for an unprofiled device, and `?? null` is load-bearing rather than
 * defensive: with `matchProfile` true, null means "one of the devices that have no profile", which
 * is exactly what "Start Unprofiled device" is offering. Sending nothing there would allocate any
 * device on the tier and quietly break the same promise in the one case that looks hardest to
 * notice.
 */
/**
 * Start a session on a device class, optionally with a build already chosen.
 *
 * THE BUILD IS THE SECOND ARGUMENT, and adding it is D3. Preinstall existed only behind `#/launch`
 * — so a person standing on the Fleet, looking at the device they want, had to leave the surface
 * where they were choosing, re-choose the same class from a picker, and only then name a build.
 * The capability was one route away from every place anyone actually decides.
 *
 * `requireCapabilities` is asked for ONLY when a build is coming, and that is the same rule
 * `startLaunch` follows: demanding `app-install` unconditionally would make a device that can
 * stream but not sideload unschedulable for somebody who only wants to look at it.
 */
async function startSession(d, { appId = null, launchAfter = false } = {}) {
  try {
    const { session } = await api('/v1/sessions', {
      method: 'POST',
      body: {
        region: d.region,
        platform: d.platform,
        tier: d.tier,
        profile: d.profile ?? null,
        matchProfile: true,
        ...(appId ? { requireCapabilities: ['app-install'] } : {}),
      },
    });
    // 202 with no device is a real answer, not a failure: the session is queued and the reaper
    // promotes it when one frees up. Said differently so nobody reads "queued" as "ready".
    if (session.deviceId) {
      toast('Session started', `${short(session.id)} on ${short(session.deviceId)} · ${String(session.state).toLowerCase()}`, 'ok');
    } else {
      toast('Queued for a device',
        `${capacityText(state.devices, d)} — so you are in line. It starts automatically when one frees up.`,
        'warn');
    }
    /**
     * THE BRING-UP STATE IS SET BEFORE NAVIGATING, not after, because `watchBringup` treats a
     * missing `state.bringup` as "somebody followed a link to a session already in flight" and
     * rejoins it with `appId: null`. Setting it afterwards would race that rejoin and silently drop
     * the build on exactly the fast path this was added for.
     */
    state.bringup = {
      sessionId: session.id,
      appId,
      launchAfter: Boolean(appId) && launchAfter,
      install: null,
      launch: null,
      error: null,
      startedAt: Date.now(),
    };

    await Promise.all([refreshDevices(), refreshSessions()]);
    await refreshHeld(true);
    render();

    /**
     * THE BRING-UP SCREEN, ALWAYS — not the cockpit.
     *
     * This jumped straight to `#/sessions/<id>` whenever the allocator came back with a device, and
     * that is most of the time on a farm whose devices are already booted. The consequence, found by
     * watching a real Start on the lab: the six-beat choreography played only when a request QUEUED
     * or when somebody used `#/launch`. On a warm farm nobody ever saw the device arrive — the
     * animation was correct and unseen.
     *
     * A QUEUED SESSION LANDS HERE TOO, and always did. That is the same screen doing the same job:
     * beat 0 is the unresolved frame, and it firms up when the allocator hands one over.
     *
     * IT IS NOT A DELAY. `watchBringup` moves to the cockpit the moment the last beat lands, so on
     * an instant allocation this is a second or two of watching a device resolve out of blur, wake,
     * and take on depth — which is the thing the sequence is for. On a cold device or a handset it
     * is the difference between a progress screen and a blank one.
     */
    go(`#/launch/${session.id}`);
  } catch (err) {
    toast('Could not start a session', err.message, 'bad');
  }
}

/**
 * "Start with a build" — D3, offered where a person is CHOOSING a device.
 *
 * A DIALOG RATHER THAN A SECOND PICKER SCREEN. `#/launch` asks two questions in sequence: which
 * class, then which build. On the Fleet the first question is already answered — the reader is
 * looking at the device — so the only thing left to ask is the second one, and a full screen to ask
 * it would send somebody away from the surface that already had what they wanted.
 *
 * OFFERED ONLY WHERE IT CAN WORK, which is the rule this console keeps relearning: no builds in the
 * library means no dialog, because a picker with nothing in it is a control on a false premise. The
 * caller checks `state.apps.length` before drawing the button at all.
 *
 * IT IS NOT THE ROW'S SECOND ROUTE TO ONE PLACE. D5 removed a `Details` button that went where the
 * device's name already went; this is a different ACTION, not a duplicate destination, and the two
 * are only superficially "a second control on the row".
 */
function startWithBuild(d) {
  const apps = state.apps;
  if (!apps.length) return;

  const pick = h('select', { class: 'field' }, apps.map((a) => h('option', {
    value: a.id,
    selected: state.launch.appId === a.id,
    text: `${a.label || a.packageName} ${a.versionName || ''}`.trim(),
  })));
  const after = h('input', { type: 'checkbox', checked: state.launch.launchAfterInstall });

  formDialog({
    title: `Start ${deviceName(d)} with a build`,
    lead: 'The farm allocates the device, then the build is queued for the worker’s next heartbeat. You will watch both on the bring-up screen.',
    fields: [
      h('label', { class: 'stack tight' }, h('span', { class: 'micro', text: 'Build' }), pick),
      h('label', { class: 'row tight' }, after,
        h('span', { class: 'secondary', text: 'Open it once the worker confirms the install' })),
      /**
       * SAID BEFORE IT HAPPENS, not discovered afterwards. Asking for a build narrows the
       * allocation to devices declaring `app-install`, so a farm whose only free device cannot
       * sideload will queue this request where a plain Start would have handed a device over.
       */
      h('p', { class: 'caption', text: 'A build needs a device that declares app-install, so this asks for a narrower device than Start alone. If none is free you will be queued.' }),
    ],
    submit: 'Start with this build',
    onSubmit: async () => {
      // Remembered for the next one: the launch screen reads the same two values, and somebody
      // installing the same build twice should not re-pick it twice.
      state.launch.appId = pick.value;
      state.launch.launchAfterInstall = after.checked;
      await startSession(d, { appId: pick.value, launchAfter: after.checked });
    },
  });
}

/**
 * What releasing THIS device does, in the words of the reset it declares — D64.
 *
 * The dialog said "restored to its clean snapshot … removes anything typed or cached" for every
 * device. On a handset that is false and it is the dangerous kind of false: a phone's reset removes
 * only what the session installed (ADR-0012), and an app the phone already had keeps everything the
 * session typed into it — which the next person on the same phone can see. Seen releasing the
 * OnePlus on the farm, 2026-10-03. The capture line was wrong the same way: a handset records no
 * video, and promising "the recording" sends somebody looking for a file that will never exist.
 */
export function releaseStory(d) {
  const caps = d?.capabilities || [];
  const captured = ['the logcat', caps.includes('screenshot') ? 'a final screenshot' : null,
    caps.includes('recording') ? 'the recording' : null].filter(Boolean);
  const keeps = `${captured.length > 1 ? `${captured.slice(0, -1).join(', ')} and ${captured.at(-1)}` : captured[0]}`
    + (captured.length > 1 ? ' are' : ' is') + ' captured as the device is released.';
  const keepsText = keeps.charAt(0).toUpperCase() + keeps.slice(1);
  if (!d || caps.includes('snapshot-reset')) {
    return {
      // "A clean state", not "its clean snapshot" (#345): a host can reset by snapshot or by
      // powerwash (CF_RESET_MODE), the device advertises the same capability for both, and what is
      // removed is the same. And "any app installed", because a suite's own appium:app install
      // never appears in the action log, so the console cannot know there was none.
      lead: 'The device will be reset to a clean state.',
      removes: ['any app installed during the session, and its data', 'session state, and anything typed or cached',
        'the WebDriver session, if a suite is attached'],
      keeps: d ? keepsText : 'The logcat, a final screenshot and the recording are captured as the device is released.',
    };
  }
  if (caps.includes('session-reset')) {
    return {
      lead: 'Every third-party app on this phone has its data cleared. It is not a snapshot restore: '
        + 'accounts, settings and anything outside those apps stay as they are.',
      removes: ['the data of every third-party app on the phone', 'the WebDriver session, if a suite is attached'],
      keeps: keepsText,
    };
  }
  return {
    lead: 'Only what this session installed is removed. Anything typed or saved in apps the phone '
      + 'already had stays on it, for the next session to see.',
    removes: ['the apps this session installed, and their data', 'the WebDriver session, if a suite is attached'],
    keeps: keepsText,
  };
}

/**
 * Release, behind a dialog.
 *
 * The second step is a real guard, not ceremony: a release resets the device, so this is the button
 * that deletes the build someone just installed, and the word "release" does not say so.
 *
 * CORRECTED 2026-09-08: the capture line once said nothing was kept; the artifact store (019), the
 * on-demand captures (022, 040) and video (045) changed that. `releaseStory` now also says it only
 * about what this device can actually capture.
 */
function askRelease(sess) {
  const name = deviceLabel(sess);
  const story = releaseStory(sess?.deviceId ? deviceById(sess.deviceId) : null);
  // Somebody else's session is said in the title and the lead, not left to a label they may not
  // have read: whatever they had on it goes with the reset (#355).
  const theirs = sess && !isMine(sess) ? (holderOf(sess) || 'an API key') : null;
  confirmDialog({
    title: theirs ? `Release ${name}? It is held by ${theirs}, not you` : `Release ${name}?`,
    lead: theirs
      ? `This session is not yours. Releasing it ends ${theirs}'s session and they lose what is on the device. ${story.lead}`
      : story.lead,
    removes: story.removes,
    keeps: story.keeps,
    confirm: 'Release & reset',
    onConfirm: () => releaseSession(sess.id),
  });
}

async function releaseSession(sessionId) {
  try {
    await api(`/v1/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    toast('Release requested', 'The device is being reset to a clean state.', 'ok');
  } catch (err) {
    toast('Could not release', err.message, 'bad');
  }
  state.held = null;
  await Promise.all([refreshDevices(), refreshSessions()]);
  /**
   * D24 — AND THE DETAIL, or the cockpit repaints the session you just ended as a live one.
   *
   * `screenCockpit` prefers `state.detail` over the polled row, and nothing here refreshed it. So
   * the confirm ran, the toast said the device was restoring, and `render()` below faithfully
   * redrew a live session with fourteen enabled controls — Power, Home, Screenshot, Install —
   * aimed at a device being wiped. The poll corrected it only once the detail passed its 10s
   * staleness threshold: measured on the farm as `mode=session` at t+2s and t+7s, `mode=ended` at
   * t+12s.
   *
   * Awaited before the render rather than fired alongside it: the whole defect was a render that
   * happened with data it had not waited for.
   */
  if (state.detail?.id === sessionId) await loadSessionDetail(sessionId);
  render();
}

/**
 * Queue one app verb and follow it to an outcome.
 *
 * The API answers 202 because nothing has reached a device yet, so a button that claimed success on
 * the 202 would be lying for the most interesting part of the wait. This polls the action and only
 * speaks when the worker has.
 */
async function runAction(app, kind) {
  const held = heldSession();
  if (!held) { toast('No device held', 'Start a session before installing anything.', 'bad'); return; }

  let action;
  try {
    const out = await api(`/v1/sessions/${encodeURIComponent(held.id)}/app-actions`, {
      method: 'POST',
      body: { appId: app.id, kind },
    });
    action = out.action;
    if (out.warning) toast(`${KIND_LABEL[kind]} queued with a warning`, out.warning, 'warn');
  } catch (err) {
    toast(`${KIND_LABEL[kind]} refused`, err.message, 'bad');
    return;
  }

  state.action = { ...action, app, kind };
  render();
  /**
   * ONE TOAST PER ACTION, AND THE OUTCOME REPLACES IT (#345). "Install queued" was a warning, and a
   * warning stays until it is dismissed, so it sat beside "Install completed" — three queued toasts
   * for three finished actions. Queued is progress, not a problem: it is a plain toast, and every
   * toast about this action shares a key, so the outcome takes its place.
   */
  const key = `action:${action.id}`;
  toast(`${KIND_LABEL[kind]} queued`, `Waiting for the device worker · ${app.packageName}`, '', { key });

  const deadline = Date.now() + 300_000;
  while (action.state === 'PENDING' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      action = (await api(`/v1/app-actions/${encodeURIComponent(action.id)}`)).action;
    } catch {
      break; // the periodic refresh still shows where it got to
    }
    state.action = { ...action, app, kind };
    render();
  }

  if (action.state === 'DONE') {
    toast(`${KIND_LABEL[kind]} completed`, `${app.packageName} ${app.versionName || ''} · ${deviceLabel(held)}`.replace(/\s+/g, ' '), 'ok', { key });
  } else if (action.state === 'FAILED') {
    toast(`${KIND_LABEL[kind]} failed`, action.error || 'The worker reported no reason.', 'bad', { key });
  } else {
    toast(`${KIND_LABEL[kind]} still queued`, 'The worker has not picked it up. It is not lost — it runs on the next heartbeat.', 'warn', { key });
  }
  await refreshActions();
  render();
}

/* ---------------------------------------------------------------------------- screen: devices */

function leaseBlock(sess) {
  return h('div', { class: 'inset stack tight' },
    h('div', { class: 'row between' },
      h('span', { class: 'row tight' }, h('span', { class: 'dot ok live' }), 'Lease active'),
      sess?.expiresAt
        ? ticker('until', sess.expiresAt, { suffix: ' remaining', cls: 'secondary' })
        : h('span', { class: 'caption', text: 'no expiry reported' }),
    ),
    sess?.expiresAt && sess?.startedAt ? leaseBar(sess.startedAt, sess.expiresAt) : null,
  );
}

function deviceCard(d) {
  const st = DEVICE_STATE[d.state] || { label: d.state, tone: '', note: '' };
  // The session holding THIS device, of however many are held (#338).
  const held = heldSessions().find((x) => x.deviceId === d.id) || null;
  const mine = Boolean(held);
  const detail = mine && state.held?.id === held.id ? state.held : null;
  const app = mine ? installedOn(held.id) : null;

  return card(null, { class: 'stack' },
    h('div', { class: 'row between' },
      h('span', { class: 'row tight' },
        // The device, at 34px. Its shape is the fastest thing on this card to read.
        deviceThumb(d, 46),
        h('span', { class: 'stack none' },
          h('span', { class: 'card-title', text: deviceName(d) }),
          h('code', { class: 'caption', text: short(d.id) }),
        ),
      ),
      pill(st.label, st.tone, { live: d.state === 'READY' }),
    ),

    /**
     * REAL or VIRTUAL, said outright rather than left to be inferred from the tier (spec §25).
     *
     * `cuttlefish` means nothing to someone who did not build this, and the difference is the one
     * thing about a device a tester most needs to know before trusting a result — a render bug that
     * reproduces on a handset and not on an emulator is the whole reason the real one is there.
     * The tier stays visible below; this is the word for it, not a replacement.
     */
    h('div', { class: 'row tight' },
      h('span', {
        class: `kindtag ${deviceKindOf(d)}`,
        title: isRealDevice(d)
          ? 'A physical handset on an agent host. Pinned to your organisation — it is never shared.'
          : 'A virtual device. Reset to a clean state between tenants.',
        text: isRealDevice(d) ? 'REAL DEVICE' : 'VIRTUAL DEVICE',
      }),
    ),

    // Dot + word + context. Never the dot alone.
    //
    // A QUARANTINED device says why IT is quarantined, not what the state generally means. The
    // generic line was "Failed health checks; never scheduled" for every one of them, including the
    // handset whose host had simply stopped beating — a sentence that sends somebody to the lab to
    // look at a phone that is fine. Same rule as the Launch screen's "busy" fix: two screens must
    // not describe one device differently, and neither may describe it wrongly.
    h('p', { class: 'help row tight' }, h('span', { class: `dot ${st.tone}` }),
      awayNote(d) || d.quarantine?.reason || d.recovery?.fromReason || st.note),

    h('div', { class: 'device-meta' },
      // Screen joins the four facts that were always here, and it is the one a tester reads first:
      // a result is only meaningful if you know what panel it was taken on. Omitted entirely rather
      // than shown as "—" when the worker sent no geometry — see `geometryText`.
      [['Platform', d.platform], ['OS', d.osVersion], ['Tier', d.tier], ['Region', d.region],
        ...(geometryText(d) ? [['Screen', geometryText(d)]] : [])].map(([k, v]) =>
        h('div', null, h('p', { class: 'micro', text: k }), h('p', { class: 'v', text: v || '—' }))),
    ),

    h('div', { class: 'stack tight' },
      h('p', { class: 'micro', text: 'Capabilities' }),
      h('div', { class: 'caps' },
        KNOWN_CAPS.map((c) => chip(c, (d.capabilities || []).includes(c))),
        (d.capabilities || []).filter((c) => !KNOWN_CAPS.includes(c)).map((c) => chip(c, true)),
      ),
    ),

    mine ? [
      leaseBlock(detail),
      h('div', { class: 'stack tight' },
        h('p', { class: 'micro', text: 'Session-only app' }),
        app
          ? h('p', { class: 'secondary', text: `${app.label || app.packageName} ${app.versionName || ''}`.trim() })
          : h('p', { class: 'help', text: 'Nothing installed in this session yet.' }),
        h('p', { class: 'caption', text: 'Releasing resets the device to a clean state and removes any app installed during the session. The action log is kept.' }),
      ),
      h('div', { class: 'row tight' },
        btn('View session', 'primary', () => go(`#/sessions/${held.id}`)),
        btn('Release', 'danger', () => askRelease(held)),
      ),
    ] : h('div', { class: 'row tight' },
      d.state === 'READY'
        ? btn(`Start ${deviceName(d)}`, 'primary', () => startSession(d))
        : null,
      btn('Details', 'ghost', () => go(`#/devices/${d.id}`)),
    ),

    /**
     * WHAT PRESSING THAT BUTTON ACTUALLY DOES, in the reader's terms.
     *
     * The sentence this replaces — "the allocator picks a ready device on this tier; it cannot be
     * pinned to one" — is accurate and answers a question nobody asked. It names a component
     * ("the allocator"), an internal grouping ("tier") and a capability the reader never expected
     * to have ("pinned"), and it leaves out the one consequence they will actually meet: that
     * pressing this when nothing is free puts them in a queue.
     *
     * Allocation is CLASS-ONLY and that fact stays — it is just stated as what will happen to you
     * rather than as what the system is.
     */
    d.state === 'READY' && !mine
      ? h('p', { class: 'caption', text: `The farm picks a free ${deviceName(d)}. If none is free when you press this, you will be queued.` })
      : null,
  );
}

function queueCard() {
  const q = queuedSessions();
  return card('Queue', { aside: pill(q.length ? `${q.length} waiting` : 'clear', q.length ? 'warn' : 'ok', { dot: false }) },
    q.length
      ? h('div', { class: 'stack' },
          q.map((s, i) => h('div', { class: 'stack tight' },
            h('div', { class: 'row between' },
              h('span', { class: 'secondary', text: `#${i + 1} ${s.region} · ${s.state.toLowerCase()}` }),
              ticker('since', s.createdAt, { prefix: 'waiting ', cls: 'caption' }),
            ),
            h('p', { class: 'caption', text: `Session ${short(s.id)} · requested ${s.region}` }),
          )),
          /**
           * NO ESTIMATE — and the REASON changed, so the sentence had to.
           *
           * This used to say the API does not report other sessions' lease times. It does now:
           * `GET /v1/sessions` returns `expiresAt` (entry 51). The absence is no longer a missing
           * field, it is that the soonest expiry is only an UPPER BOUND on the wait — a holder can
           * release early, and a queued session ahead of you takes the device first. Same answer,
           * and a reason that is still true, which is the difference between a decision and a
           * leftover. `fleetHeadline` carries the same reasoning; the two must not drift.
           */
          h('p', { class: 'caption', text: 'A queued session starts automatically when a device frees up. There is no estimate here because the soonest lease to expire is only an upper bound — a holder can release early, and anyone ahead of you takes the device first.' }),
        )
      // The TITLE is a session fact and stays one; the BODY was a capacity claim read off the
      // session table, and is now read off the devices. See `capacityState`.
      : empty('Nobody is waiting.', capacityState().sentence),
    q.length ? h('div', { class: 'mt-md' }, btn('Open queue', 'ghost wide', () => go('#/queue'))) : null,
  );
}

function activityCard(filter) {
  const acts = (filter ? state.actions.filter(filter) : state.actions).slice(0, 8);
  return card('Recent activity', {},
    acts.length
      ? timeline(acts.map((a) => {
          const meta = ACTION_STATE[a.state] || { label: a.state, tone: '' };
          const app = appById(a.appId);
          /**
           * THE APP SEGMENT IS OMITTED, not filled with a placeholder. `short(null)` returns an em
           * dash, which landed directly beside the separator em dash and produced "video-start — —
           * succeeded". A recording has no package name and never will, so the honest row names the
           * action and its outcome and stops.
           */
          const subject = APP_KINDS.has(a.kind)
            ? ` ${app?.packageName || short(a.appId)}`
            : '';
          return {
            tone: meta.tone,
            title: `${KIND_LABEL[a.kind] || a.kind}${subject} — ${meta.label.toLowerCase()}`,
            note: `${ago(a.finishedAt || a.requestedAt)}${a.error ? ` · ${a.error}` : ''}`,
          };
        }))
      : empty('Nothing has happened yet.', 'App actions appear here as workers confirm them.'),
  );
}

/* ============================================================================ the fleet =======
 *
 * ONE SURFACE, FOUR LENSES — direction B in document 03, chosen 2026-09-04.
 *
 * Devices, Sessions and Queue were three routes answering one question: CAN I GET A DEVICE RIGHT
 * NOW, AND IF NOT, WHY NOT. The free count was on Devices, the wait was on Queue, and who was
 * holding what was on Sessions — so the engineer arriving mid-incident had to visit three pages and
 * assemble the answer themselves. They also all read the same allocator state, which meant three
 * places to keep consistent and three chances to disagree on a refresh.
 *
 * The lens is a VIEW, not a filter: one data source, one poll, four questions.
 *
 *   capacity   everything, ordered by whether you can have it. The default, because it is the
 *              question that brought you here.
 *   catalogue  the same fleet as products — for choosing a screen size, and for a buyer.
 *   live       the sessions that hold a device right now.
 *   waiting    the queue, with positions.
 *
 * LAUNCH IS NOT A LENS AND NOT A ROUTE. Launching is something you DO, and it always begins from a
 * device you are already looking at — so Start lives on every row instead. That is also what makes
 * the substitution problem addressable at all: on one surface the thing you clicked and the thing
 * you got are the same object, and the console can say so when they differ.
 */

const LENSES = [
  ['capacity', 'Capacity'],
  ['catalogue', 'Catalogue'],
  ['live', 'Live'],
  ['waiting', 'Waiting'],
];

/**
 * The Infrastructure sections (ADR-0038).
 *
 * SIX, and each answers one of the questions the page exists for: what do we have and is it healthy
 * (Overview), what is each machine doing (Hosts), what is running on them (Services), what capacity
 * do they carry (Devices), what is it costing (Usage & Cost), and what happened (Events).
 *
 * Ordered by how often they are opened, not by hierarchy. Overview is where an incident starts and
 * Events is where it is reconstructed afterwards.
 */
const INFRA_SECTIONS = [
  ['overview', 'Overview'],
  ['hosts', 'Hosts'],
  /**
   * CLOUD — everything the project contains, which is not the same set as Hosts.
   *
   * Hosts are machines running an agent: one VM on this farm. The project also holds the CONTROL
   * PLANE, 180 GB of disk, three snapshots and two reserved addresses — all of which bill whether or
   * not anything is running, and none of which appeared anywhere in the product. It sits next to
   * Hosts because the question "what do we actually have" is answered by both together.
   */
  ['cloud', 'Cloud'],
  ['services', 'Services'],
  ['devices', 'Devices'],
  ['usage', 'Usage & Cost'],
  ['events', 'Events'],
];

/**
 * The one line at the top that answers the arriving engineer.
 *
 * It states the WORST TRUE THING first — fully booked before free counts — because somebody who
 * cannot get a device needs to know that before they read anything else, and somebody who can will
 * find out by the button being there.
 */
/**
 * WHEN THE NEXT DEVICE IS GUARANTEED FREE — D4, and the whole difference is the word "guaranteed".
 *
 * Document 03 wants "the next X1 Pro frees in about 12 minutes" and its own CONFIRM note says the
 * line "needs lease-expiry-derived ETA". The data is there — every live session carries `expiresAt`
 * — and the reason this stayed unbuilt is that the soonest expiry is an UPPER BOUND on two counts:
 * a holder can release early, and a queued session ahead of you takes the device first.
 *
 * Both objections are about "about". Neither touches the statement the bound actually supports:
 * this device WILL be free by then, because the reaper enforces the lease. So the sentence says
 * "in at most 12 minutes" rather than "in about 12 minutes" — a fact instead of an estimate, and
 * the reader can tell the difference between a promise and a guess.
 *
 * IT IS ABOUT THE DEVICE, NOT ABOUT YOUR WAIT, which is the design's framing too. Saying "you get
 * one in 12 minutes" would be false with anybody ahead of you; saying when the device frees is true
 * whoever ends up with it, and the queue length is stated one clause earlier.
 */
function nextGuaranteedFree() {
  const now = Date.now();
  let best = null;
  for (const s of state.sessions) {
    if (!LIVE_SESSION_STATES.has(s.state) || !s.deviceId || !s.expiresAt) continue;
    const at = new Date(s.expiresAt).getTime();
    // A lease already past its expiry is one the reaper has not swept yet. Rendering it as "in 0
    // seconds" would put a countdown on the page that has already finished.
    if (!Number.isFinite(at) || at <= now) continue;
    if (!best || at < best.at) best = { at, deviceId: s.deviceId };
  }
  if (!best) return null;
  const device = deviceById(best.deviceId);
  return {
    name: device ? deviceName(device) : 'device',
    inWords: lengthInWords(new Date(now).toISOString(), new Date(best.at).toISOString()),
  };
}

/**
 * WHETHER A SESSION CAN START, DERIVED ONCE, FROM THE DEVICES.
 *
 * Four surfaces answered this question and three of them answered it from `state.sessions`: the
 * queue card, both empty states on the Waiting lens, and the capacity half of `fleetHeadline`. That
 * is a false premise. The session table knows who is HOLDING a device; it knows nothing about
 * whether one could be handed out — so on 2026-09-09, with all five devices quarantined, the
 * console said "Every device is on its clean snapshot", "All devices are available" and "Every
 * device is in use" on three panels while its own header, reading the same API, said 0 of 5 ready.
 * Each of those sentences was true about sessions and false about capacity, which is the shape this
 * console keeps shipping: copy asserting a fact it never checked.
 *
 * THE THREE-WAY SPLIT IS THE WHOLE POINT, and it is the same distinction `BUSY_STATES` was written
 * for one screen over. A busy device comes back on its own and "wait" is right advice. A
 * quarantined or offline one needs a person, and telling somebody to wait for it is precisely the
 * failure being fixed here — they wait for a handover that cannot happen.
 */
function capacityState() {
  const total = state.devices.length;
  const ready = state.devices.filter((d) => d.state === 'READY').length;
  const busy = state.devices.filter((d) => BUSY_STATES.has(d.state)).length;
  const blocked = total - ready - busy;

  /**
   * COUNTED BY STATE, NOT SUMMED. "3 quarantined" and "3 offline" send an operator to two different
   * places — one to the device's own screen, one to the host that stopped reporting it — and "3
   * need attention" sends them to neither. The labels are `DEVICE_STATE`'s, so this sentence and
   * the fleet table cannot come to call the same device two different things.
   */
  const counts = {};
  for (const d of state.devices) {
    if (d.state === 'READY' || BUSY_STATES.has(d.state)) continue;
    const label = (DEVICE_STATE[d.state]?.label || d.state).toLowerCase();
    counts[label] = (counts[label] || 0) + 1;
  }
  const blockedWords = Object.entries(counts).map(([label, n]) => `${n} ${label}`).join(', ');

  /**
   * BUSY IS TWO THINGS, AND ONLY ONE OF THEM IS "IN USE" (#345).
   *
   * `BUSY_STATES` also holds a device that is being reset or prepared — nobody has it, and it comes
   * back by itself in a minute. Calling that "in use" sent somebody to look for a holder who did not
   * exist. Counted by the same labels the table uses ("in use", "resetting", "preparing").
   */
  const held = state.devices.filter((d) => HELD_STATES.has(d.state)).length;
  const busyCounts = {};
  for (const d of state.devices) {
    if (!BUSY_STATES.has(d.state)) continue;
    const label = (DEVICE_STATE[d.state]?.label || d.state).toLowerCase();
    busyCounts[label] = (busyCounts[label] || 0) + 1;
  }
  const busyWords = Object.entries(busyCounts).map(([label, n]) => `${n} ${label}`).join(', ');

  /** Always true, whatever the fleet is doing. Safe as the body of any "nothing is happening" card. */
  const sentence = total === 0
    ? 'No devices are registered. Start a worker and one appears within a heartbeat.'
    : ready > 0
      ? `${ready} of ${total} device${total === 1 ? '' : 's'} ready to allocate.`
      : busy > 0 && blocked > 0
        ? `Nothing can be allocated: ${busyWords}, ${blockedWords}.`
        : busy > 0 && held === busy
          ? 'Every device is in use. Each one returns to the pool on its own.'
          : busy > 0
            ? `Nothing is free right now: ${busyWords}. Each one returns to the pool on its own.`
            : `Nothing can be allocated — ${blockedWords}.`;

  /**
   * The same answer for the zero case only, and NULL the rest of the time — so a caller that has a
   * positive sentence of its own cannot render this one by accident.
   */
  const none = ready > 0 ? null : sentence;

  return { total, ready, busy, blocked, blockedWords, sentence, none };
}

function fleetHeadline() {
  const cap = capacityState();
  const free = cap.ready;
  const waiting = queuedSessions().length;
  const held = state.sessions.filter((x) => LIVE_SESSION_STATES.has(x.state) && x.deviceId).length;

  if (!state.devices.length) {
    return { capacity: cap.sentence, queue: '', waiting: 0 };
  }

  /**
   * "EVERY DEVICE IS IN USE" WAS A GUESS DRESSED AS A COUNT. It was the else-branch of `free === 0`,
   * so it said "in use" about a fleet that was entirely quarantined — see `capacityState`. The
   * positive half keeps the design's word ("free"); only the zero case, which was the wrong one,
   * defers to the allocator's own sentence.
   */
  const capacity = free === 0
    ? cap.none
    : `${free} of ${state.devices.length} device${state.devices.length === 1 ? '' : 's'} free.`;

  /**
   * THE ETA, ONLY WHERE IT ANSWERS SOMETHING. With a device free the question is not "when" — it is
   * already "now" — so the bound is computed for a full farm and for nothing else.
   */
  const eta = free === 0 ? nextGuaranteedFree() : null;
  /**
   * THE FALLBACK IS NOT UNCONDITIONAL, AND THAT WAS THE SECOND HALF OF THE SAME BUG. "The farm
   * hands over the moment a lease ends" is a promise about a lease, and a farm whose devices are
   * all quarantined has none — nobody is holding anything, so nothing is going to end. A person
   * told this waits for a handover that cannot happen, which is exactly what the queue was
   * reported doing. It is the right fallback only where something is actually busy.
   */
  const frees = eta
    ? `the next ${eta.name} frees in at most ${eta.inWords}.`
    // The design's own fallback, for a farm whose held sessions carry no lease to derive from.
    : cap.busy > 0
      ? 'the farm hands over the moment a lease ends.'
      : `no device is coming back on its own — ${cap.blockedWords}.`;

  const queue = waiting === 0
    // Worth saying on a full farm: "nobody is waiting" plus a bound is the difference between
    // "come back later" and a number somebody can decide on.
    ? (held ? (eta ? `Nobody is waiting — ${frees}` : 'Nobody is waiting.') : '')
    : `${waiting === 1 ? 'One person is' : `${waiting} people are`} waiting — ${frees}`;

  return { capacity, queue, waiting };
}

/** `you`, a colleague's email, a CI run, or nothing — in that order of usefulness. */
function holderOf(sess) {
  if (!sess) return null;
  const mine = state.me?.user?.email;
  if (sess.holder && mine && sess.holder === mine) return 'you';
  if (sess.holder) return sess.holder;
  // An API key opened it. The run id is the only handle its owner would recognise.
  if (sess.run?.runId) return `CI run ${sess.run.runId}`;
  return null;
}

/** The live session holding this device, if any. */
function sessionHolding(deviceId) {
  return state.sessions.find((x) => x.deviceId === deviceId && LIVE_SESSION_STATES.has(x.state)) || null;
}

/**
 * CAPACITY — everything, ordered by whether you can have it.
 *
 * Free first, then in use (they come back on their own), then out of the pool (they do not). That
 * ordering IS the answer to the page's question, so it is not configurable and there is no sort
 * control: a table you have to sort before it tells you anything has not told you anything.
 */
/**
 * "THE ONLY FREE DEVICE IS NOT THE ONE YOU WANTED" — document 03's substitution notice.
 *
 * The one moment the Fleet surface exists to make honest, and the last piece of it to be built. It
 * fires on a narrow, checkable condition:
 *
 *   1. something IS free, so there is a real choice to describe;
 *   2. the class you have been working on is NOT free;
 *   3. the free device is a different SHAPE, not merely a different name.
 *
 * THE THIRD CLAUSE IS THE ONE THAT MATTERS. Two classes with the same geometry are interchangeable
 * for the thing this warns about — a layout that will not match — so warning about them would be
 * noise, and noise here trains people to dismiss the notice that is real (ADR-0016: geometry is why
 * somebody picked a device).
 *
 * WHAT "THE ONE YOU WANTED" MEANS, precisely: the class of the most recent session this org
 * opened. Not a preference anybody typed — inferring intent from a stored setting nobody set would
 * be worse than saying nothing. If the org has never run a session there is no expectation to
 * violate, and this returns null.
 *
 * NO ETA, for the reason `fleetHeadline` and the queue card both give. The design's mockup reads
 * "in about 12 minutes"; its own CONFIRM note says that line needs lease-expiry-derived ETA and
 * that "without it the copy becomes 'next free when a lease ends'". We do not have it, so it does.
 */
function substitutionNotice() {
  const free = state.devices.filter((d) => d.state === 'READY');
  if (!free.length) return null;

  // The class most recently worked on, from the newest session that named a device.
  const recent = state.sessions.find((x) => x.deviceId);
  const wanted = recent ? deviceById(recent.deviceId) : null;
  if (!wanted) return null;

  const wantedClass = deviceClass(wanted);
  if (free.some((d) => deviceClass(d) === wantedClass)) return null;

  // A different NAME is not a warning; a different SHAPE is.
  const sameShape = (a, b) => a?.screen?.width === b?.screen?.width
    && a?.screen?.height === b?.screen?.height;
  const different = free.filter((d) => !sameShape(d, wanted));
  if (!different.length) return null;

  const alt = different[0];
  const shape = geometryText(alt) ? `a ${alt.screen.width} \u00d7 ${alt.screen.height} screen` : 'a different screen';

  return h('section', { class: 'card gate waiting mt-gap' },
    h('p', { class: 'card-title', text: 'The only free device is not the one you wanted' }),
    h('p', { class: 'help' },
      `${deviceName(alt)} has ${shape} \u2014 a different shape from the ${deviceName(wanted)} you `
      + 'have been testing on. Starting it is fine, but layout will not match.'),
    h('div', { class: 'row tight mt-lg' },
      btn(`Queue for ${deviceName(wanted)}`, 'primary', () => startSession(wanted)),
      btn(`Start ${deviceName(alt)} anyway`, 'ghost', () => startSession(alt))),
    h('p', { class: 'caption mt-md', text:
      'Queueing hands you the class you asked for the moment a lease ends \u2014 there is no estimate '
      + 'here, because the soonest expiry is only an upper bound.' }),
  );
}

function fleetCapacity() {
  const rank = (d) => (d.state === 'READY' ? 0 : BUSY_STATES.has(d.state) ? 1 : 2);
  const rows = [...state.devices].sort((a, b) =>
    rank(a) - rank(b) || deviceName(a).localeCompare(deviceName(b)));

  if (!rows.length) {
    return card(null, {}, empty('No devices are registered in this region yet.',
      'Start a worker and it appears here within a heartbeat.'));
  }

  /**
   * D17 — WHICH OF THE TWO IS THIS?
   *
   * Two unprofiled Cuttlefish devices are genuinely interchangeable to the allocator and render as
   * two identical rows: same name, same geometry, same everything the farm knows. That is honest —
   * they ARE two devices of one kind — but a person looking at a row and asking "is this the one I
   * quarantined" had nothing to answer with except eight characters of id set in caption grey,
   * sized and coloured to be ignored.
   *
   * NOTHING IS INVENTED HERE. There is no second fact to show: no serial, no instance number, no
   * host (ADR-0026 keeps that off tenant surfaces deliberately). The id IS the distinguishing fact,
   * so the fix is to stop styling it as an afterthought on the rows where it is doing the work —
   * and to say why it matters, in a title, on exactly those rows. A device whose name is unique
   * keeps the quiet caption, because there the id is genuinely incidental.
   */
  const twins = new Map();
  for (const d of rows) twins.set(deviceName(d), (twins.get(deviceName(d)) || 0) + 1);

  return card(null, { class: 'flat' }, h('table', { class: 'table fleet-table' },
    h('thead', null, h('tr', null,
      h('th', { text: 'Device' }),
      h('th', { text: 'Screen' }),
      h('th', { text: 'State' }),
      h('th', { text: 'Holder' }),
      h('th', { class: 'right', text: '' }),
    )),
    h('tbody', null, rows.map((d) => {
      const st = DEVICE_STATE[d.state] || { label: d.state, tone: '', note: '' };
      const sess = sessionHolding(d.id);
      const who = holderOf(sess);
      // Any session this org holds, not only the newest: the older one's row offered nothing (#338).
      const mine = sess && heldSessions().some((x) => x.id === sess.id);

      return h('tr', null,
        /**
         * NAME, ID — AND THE FRAME, which I removed once and was wrong to.
         *
         * Entry 51 took the thumbnail out of this table with a reason that was true about the
         * SIZE I had given it: at 14px a device frame is a dark smudge and the SCREEN column beside
         * it already states the geometry in words. But document 03's fleet mockup has a frame on
         * every row, and the answer to "too small to read" is a taller row, not an absent
         * component. It is what makes this table read as a rack of devices rather than as a
         * spreadsheet about devices — and a 720x1280 row is visibly stubbier than a 1080x2340 one,
         * which is a fact you can see before you have read anything.
         */
        /**
         * THE NAME IS THE LINK, so the row can carry ONE button — document 03's fleet rows have
         * exactly one, and the second was costing more than it bought. "Details" sat on every row
         * including the three that already had the action you actually wanted, so the column read
         * as two choices where there was really one plus a footnote.
         *
         * The whole name block is the target rather than the text alone: a 40px-tall row with a
         * device drawn in it is a much easier thing to hit than eleven characters of it.
         */
        h('td', null, h('button', {
          class: 'row tight fleet-open', type: 'button',
          title: `Open ${deviceName(d)}`,
          onclick: () => go(`#/devices/${d.id}`),
        },
          deviceThumb(d, 40),
          (() => {
            const shared = (twins.get(deviceName(d)) || 0) > 1;
            return h('span', { class: 'stack none' },
              h('span', { class: 'fleet-name', text: deviceName(d) }),
              h('code', {
                class: shared ? 'fleet-id shared' : 'caption',
                text: short(d.id),
                title: shared
                  ? `${twins.get(deviceName(d))} devices share this name. The id is what tells them apart.`
                  : null,
              }),
            );
          })(),
          isRealDevice(d) ? h('span', { class: 'kindtag real', text: 'REAL' }) : null,
        )),

        // Geometry, in the register it came from. The dp width is the number a layout bug is
        // actually expressed in, so it earns its place beside the pixels.
        h('td', null, geometryText(d)
          ? h('span', { class: 'stack none' },
              h('code', { class: 'caption', text: `${d.screen.width} × ${d.screen.height}` }),
              // DENSITY AND WIDTH, both. They answer different questions: dpi is what an asset is
              // rasterised for, dp is the number a layout bug is expressed in. Document 03 shows
              // the pair; this column used to show only the second.
              h('span', { class: 'caption mono', text: [
                d.screen.density ? `${d.screen.density}dpi` : null,
                widthDp(d).replace(' dp', 'dp'),
              ].filter(Boolean).join(' \u00b7 ') }))
          // D2 — a blank geometry says WHY it is blank when the answer is "nobody has asked lately".
          : h('span', { class: 'stack none' },
              h('span', { class: 'caption', text: 'not reported' }),
              heardFrom(d) ? h('span', { class: 'caption warn-text', text: heardFrom(d) }) : null)),

        h('td', null, h('span', { class: 'stack none' },
          pill(st.label, st.tone, { live: d.state === 'READY' }),
          // WHEN, beside the state and never inside it — a lease that is ticking down, or how long
          // a quarantine has stood. Both are facts the state alone does not carry.
          sess?.expiresAt
            ? ticker('until', sess.expiresAt, { suffix: ' left', cls: 'caption' })
            : awayNote(d)
              ? h('span', { class: 'caption', text: ago(d.away.since) })
              : d.quarantine?.at
                ? h('span', { class: 'caption', text: ago(d.quarantine.at) })
                : null,
        )),

        /**
         * WHO HAS IT — and for a free device, nobody, said as an em-dash.
         *
         * The obvious filler here is the state's own note ("Allocatable now"), and it is wrong: it
         * restates the pill one column to the left, so the row says the same thing twice and the
         * column stops meaning "holder". A quarantine reason is different — that IS what occupies
         * the device, and it is the operator's first question.
         */
        /**
         * AND AN ESCALATED DEVICE SAYS SO HERE — D21 on the Fleet.
         *
         * `st.note` for CLEANING is "Snapshot restore in progress", which is exactly wrong once the
         * budget is spent: nothing is in progress and nothing will be until somebody resumes it.
         * Seen on the live farm, on a row whose pill read RESTORING for twenty minutes.
         */
        h('td', null, who
          ? h('span', { class: 'stack none' },
              h('span', { class: 'secondary', text: who }),
              sess?.startedAt ? h('span', { class: 'caption', text: `since ${when(sess.startedAt).split(', ').pop()}` }) : null)
          : d.resetEscalation?.at
            ? h('span', { class: 'stack none' },
                h('span', { class: 'caption bad-text', text: 'its reset gave up' }),
                h('span', { class: 'caption', text: `${ago(d.resetEscalation.at)} — open it to resume` }))
            : h('span', { class: 'caption', text: awayNote(d) || d.quarantine?.reason || (d.state === 'READY' ? '—' : st.note) })),

        /**
         * ONE ACTION PER ROW, and it is the one that applies to THIS device in THIS state. Start
         * where it is free, the cockpit where you already hold it, recovery where it is out of the
         * pool — and Details as the fallback, because every device has something to say.
         */
        h('td', { class: 'right' }, h('div', { class: 'rowactions' },
          mine
            ? btn('Open cockpit', 'tiny primary', () => go(`#/sessions/${sess.id}`))
            : d.state === 'READY'
              ? btn(`Start ${deviceName(d)}`, 'tiny primary', () => startSession(d))
              /**
               * NOT RECOVER ON A HOST-OFF DEVICE — Health already refused it, and this row was the
               * one the comment there said still needed fixing. A recovery asks the host that is not
               * answering; the way forward is starting the host (2026-09-15 walkthrough).
               */
              : hostIsOffFor(d)
                ? (farmHostIsOffFor(d) ? hostOffAction() : null)
                : d.state === 'QUARANTINED'
                  ? btn('Recover', 'tiny ghost', () => askReleaseQuarantine(d))
                  : null,
          /**
           * D3 — THE BUILD, FROM THE ROW YOU ARE ALREADY LOOKING AT.
           *
           * Only on a free device this org does not already hold, and only when the library has
           * something to install: a build picker for an empty library is a control whose premise is
           * false, and one on a busy row would queue a session against a device somebody else has.
           */
          !mine && d.state === 'READY' && state.apps.length
            ? btn('With a build…', 'tiny ghost', () => startWithBuild(d))
            : null,
          /**
           * NO Details BUTTON AT ALL — the device's name is the link.
           *
           * The condition here used to keep one for the in-between states, which meant every in-use
           * row carried two controls to the same destination: the name I had just made a link, and
           * a button beside it. Found by clicking every control on the screen and reading where
           * each one went. A row with one action reads as a decision; a row with two reads as a
           * menu, which is what removing the button was for.
           */
        )),
      );
    })),
  ));
}

/**
 * CATALOGUE — the fleet advertised as products.
 *
 * The buyer's page, and also the page an engineer uses to CHOOSE A SCREEN SIZE. It answers "what
 * can I test on" before "what is free right now", which is why it is grouped by class rather than
 * listing devices: a class is what the allocator hands over (ADR-0025), so it is the only unit a
 * card here can honestly promise.
 *
 * The free count is a FRACTION on every card, because "2 of 2 free" and "0 of 2 free" are the same
 * card with different consequences and the denominator is what tells them apart.
 */
function fleetCatalogue() {
  const classes = new Map();
  for (const d of state.devices) {
    const key = deviceClass(d);
    if (!classes.has(key)) classes.set(key, []);
    classes.get(key).push(d);
  }
  if (!classes.size) {
    return card(null, {}, empty('Nothing to show yet.', 'No device has registered with this farm.'));
  }

  /**
   * Free first, then flagship before standard.
   *
   * Free is the primary key because this is a catalogue of things you may be about to take, and one
   * you cannot have belongs below one you can. Within that, the order is the CLASS RANK rather than
   * the name — sorting alphabetically put "MFARM X1" above "MFARM X1 Pro", so the flagship led with
   * its cheaper sibling, which is the wrong first impression on the one page that is also a sales
   * surface.
   */
  const rank = (d) => ({ FLAGSHIP: 0, STANDARD: 1, 'NO PROFILE': 2, 'REAL DEVICE': 3 }[classBlurb(d).badge] ?? 4);
  const groups = [...classes.entries()].sort((a, b) => {
    const freeA = a[1].some((d) => d.state === 'READY') ? 0 : 1;
    const freeB = b[1].some((d) => d.state === 'READY') ? 0 : 1;
    return freeA - freeB || rank(a[1][0]) - rank(b[1][0]) || deviceName(a[1][0]).localeCompare(deviceName(b[1][0]));
  });

  /**
   * PHYSICAL HANDSETS GET A STRIP, NOT A CARD — document 05 §02 puts them in a full-width row under
   * the grid rather than beside the virtual classes.
   *
   * The reason is that they are different IN KIND, not merely a fourth product: they cannot be
   * reset from a snapshot (only apps are cleared between sessions), they are named by their own
   * model number rather than an MFARM class, and there is generally one of each. A peer card
   * invites the comparison "which of these four should I pick", and for a handset that is the wrong
   * question — you take the handset because it is that phone, or you do not.
   */
  const physical = groups.filter(([, m]) => isRealDevice(m[0]));
  const virtual = groups.filter(([, m]) => !isRealDevice(m[0]));

  return [
    h('div', { class: 'catgrid' }, virtual.map(([, members]) => {
    const d = members[0];
    const free = members.filter((x) => x.state === 'READY').length;
    // COMING BACK vs NEVER COMING BACK. A device somebody else is using frees up on its own; a
    // quarantined or offline one does not, and the allocator only ever promotes onto READY.
    const coming = members.some((x) => BUSY_STATES.has(x.state));
    // "All in use" only when somebody holds one (#345): a class whose only device is being reset
    // or prepared has nobody to wait for, and said so wrongly inside the glass.
    const comingWord = members.some((x) => HELD_STATES.has(x.state)) ? 'all in use' : 'back shortly';
    const { badge, blurb } = classBlurb(d);
    /**
     * THE INTERSECTION, not the union. A class can only promise what EVERY device in it can do,
     * because the allocator may hand over any of them — advertising a capability that two of three
     * devices declare is advertising a coin toss.
     */
    const caps = members.reduce(
      (acc, x) => acc.filter((c) => (x.capabilities || []).includes(c)),
      [...(d.capabilities || [])]);

    return card(null, { class: 'stack cat-card' },
      h('div', { class: 'row between' },
        h('span', { class: `kindtag ${isRealDevice(d) ? 'real' : 'virtual'}`, text: badge }),
        h('span', { class: `caption${free ? '' : ' warn-text'}`, text: `${free} of ${members.length} free` }),
      ),

      /**
       * THE DEVICE IS THE HERO, on the right, at full card height — document 05 §02. It was a 108px
       * thumbnail tucked beside the title, which makes the card a text block with a picture in it;
       * the design makes it a product card, where the shape is the first thing read and the specs
       * explain it. On a page whose whole job is "choose a screen size", the screen should be the
       * largest thing on the card.
       *
       * And when the class has nothing free, the panel says so INSIDE the glass rather than in a
       * caption below — the panel is what is unavailable.
       */
      h('div', { class: 'cat-body' },
        h('div', { class: 'stack tight' },
          h('span', { class: 'card-title', text: deviceName(d) }),
          h('p', { class: 'help cat-blurb', text: blurb }),
        ),
        /**
         * THE SAME THREE CASES AS THE BUTTON BELOW IT, and it used to have two. `free ? null : 'all
         * in use'` printed "all in use" over a class whose every device was quarantined — on a card
         * whose own footer, four lines down, correctly said the class was out of the pool. One card
         * said both things at once, on the screen most likely to be shown to a buyer.
         *
         * This is the fifth surface of the defect `capacityState()` was written to end; that fix
         * reached the queue card, both Waiting empty states and the fleet headline, and did not
         * reach the glass. `coming` is the same busy-versus-unavailable distinction the action row
         * already makes, so the panel and the button can no longer disagree.
         */
        h('div', { class: 'cat-hero' },
          staticFrame(d, 230, 'off', free ? null : coming ? comingWord : 'out of the pool'),
        ),
      ),

      h('div', { class: 'device-meta' },
        [['Screen', geometryText(d) ? `${d.screen.width} × ${d.screen.height}` : null],
          ['Density', d.screen?.density ? `${d.screen.density} dpi` : null],
          ['Layout width', widthDp(d)],
          ['Android', d.osVersion]]
          .filter(([, v]) => v)
          .map(([k, v]) => h('div', null,
            h('p', { class: 'micro', text: k }),
            h('p', { class: 'v mono', text: v }))),
      ),

      caps.length
        ? h('div', { class: 'caps' }, caps.map((c) => chip(c, true)))
        : h('p', { class: 'caption', text: 'The devices in this class declare no capabilities in common.' }),

      /**
       * THREE CASES, AND THE THIRD IS THE ONE THAT MATTERS.
       *
       * Free: start it. Busy: join the queue — a real and often correct choice, and the reason
       * ADR-0025 makes the allocator queue rather than hand over a different class.
       *
       * BUT A CLASS WITH NOTHING COMING BACK MUST NOT OFFER A QUEUE. Every device quarantined or
       * offline means the queue is one nothing will ever serve: the allocator only promotes onto a
       * READY device, so pressing it buys a session that waits forever. The first draft offered it
       * anyway, because it only asked whether anything was FREE — the same "busy versus
       * unavailable" distinction the launch picker already makes, missed one screen over.
       */
      /**
       * SHORT LABELS, because the card already says the name — document 05 §02 has "Start one" and
       * "Join queue · 2 ahead". Repeating "MFARM X1 Pro" in a button eighteen pixels under a
       * heading that says "MFARM X1 Pro" is words the reader has to check rather than read.
       *
       * The QUEUE LENGTH is on the button, though, and it is the one number that changes the
       * decision: "join a queue" and "join a queue with four people in it" are different offers.
       * Counted from the sessions already waiting, not invented.
       */
      h('div', { class: 'row tight' },
        free
          ? btn('Start one', 'primary', () => startSession(d))
          : coming
            ? btn(queuedSessions().length
              ? `Join queue \u00b7 ${queuedSessions().length} ahead`
              : 'Join queue', 'ghost', () => startSession(d))
            : null,
        // D3 again, on the surface whose whole job is choosing: this card is where somebody picks a
        // screen size, and "with the build I am testing" is part of that choice, not a later step.
        free && state.apps.length
          ? btn('With a build…', 'ghost', () => startWithBuild(d))
          : null,
        btn('Full specification', 'ghost', () => go(`#/devices/${d.id}`)),
      ),

      free || coming
        ? null
        : h('p', { class: 'caption', text: members.length === 1
            ? 'Out of the pool. Nothing is queued for it, because a queue here would never be served.'
            : 'Every device in this class is out of the pool. A queue here would never be served.' }),
    );
    })),

    physical.length ? physicalStrip(physical) : null,
  ];
}

/**
 * The handsets, summarised in one row — document 05 §02.
 *
 * States the two things that make a real phone different from a class, both of which are facts
 * about the hardware rather than opinions: it cannot be snapshot-reset, and it is named by its own
 * model number. The count and the names come from the fleet, so a farm with none of them shows
 * nothing at all rather than an empty section explaining an absence.
 */
function physicalStrip(groups) {
  const all = groups.flatMap(([, m]) => m);
  const free = all.filter((d) => d.state === 'READY');
  const names = [...new Set(all.map((d) => deviceName(d)))];

  return card(null, { class: 'phystrip mt-gap' },
    h('div', { class: 'row tight' },
      staticFrame(all[0], 92),
      h('div', { class: 'stack tight' },
        h('div', { class: 'row tight' },
          h('span', { class: 'card-title', text: 'Physical handsets' }),
          h('span', { class: 'kindtag real', text: `${all.length} in the farm` })),
        h('p', { class: 'help cat-blurb' },
          'Real phones plugged into a real machine. They cannot be reset from a snapshot \u2014 only '
          + 'apps are cleared between sessions \u2014 and they are named by their own model number, '
          + 'not an MFARM class. ',
          // The specific ones, and their state, because "we have handsets" is not actionable and
          // "one SM-S918B, out of the pool" is.
          h('span', { class: 'secondary', text: names.join(', ') }),
          free.length ? `, ${free.length} free.` : ', all out of the pool.'),
      ),
      h('span', { class: 'spacer' }),
      btn(free.length ? 'Start one' : 'See it', free.length ? 'primary' : 'ghost',
        () => (free.length ? startSession(free[0]) : go(`#/devices/${all[0].id}`))),
    ),
  );
}

/**
 * THE FLEET, and the four lenses over it.
 *
 * The old routes still work — `#/devices`, `#/sessions`, `#/queue` land here on the lens that used
 * to be that page — so no bookmark, no `G` shortcut and no muscle memory breaks. That is the whole
 * reason the lens is in the URL rather than in local state.
 */
function screenFleet() {
  const lens = state.lens || 'capacity';
  const waiting = queuedSessions().length;
  const live = liveSessions().length;
  const counts = { live, waiting };

  return [
    /**
     * THE HEADLINE IS A NODE, NOT A STRING — document 03 sets the waiting clause apart in amber.
     *
     * It was one flat sentence, and the half that changes what you do next ("two people are
     * waiting") read exactly like the half that does not ("every device is in use"). Emphasis here
     * is not decoration: it is the difference between a fact and a fact you have to act on. The
     * WORDS still carry it on their own, so nothing is conveyed by colour alone.
     */
    pageHead([{ label: 'Farm' }], 'Fleet', null, null, (() => {
      const hl = fleetHeadline();
      return h('p', { class: 'page-sub' },
        hl.capacity,
        hl.queue ? ' ' : null,
        hl.queue
          ? h('span', { class: hl.waiting ? 'warn-text' : '', text: hl.queue })
          : null);
    })()),

    hostOffBanner(),

    // Tabs to assistive tech as well as to the eye (#364), as AI testing's sections already were.
    h('div', { class: 'row tight mb-gap lensrow', role: 'tablist', 'aria-label': 'Fleet' }, LENSES.map(([key, label]) => h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(lens === key),
      class: `lens${lens === key ? ' on' : ''}`,
      onclick: () => go(`#/fleet/${key}`),
    },
      label,
      // A count only where a count is the point. "Capacity 5" would be a second, worse copy of the
      // headline; "Waiting 2" is the number somebody is looking for.
      counts[key] ? h('span', { class: 'lens-n', text: String(counts[key]) }) : null,
    ))),

    lens === 'catalogue' ? fleetCatalogue()
      // D22 — the same predicate the badge above is counted from, so the tab and the table cannot
      // describe different sets again.
      : lens === 'live' ? screenSessionsBody(liveSessions(), { live: true })
        : lens === 'waiting' ? screenQueueBody()
          // FULL WIDTH, and no rail. The rail carried a queue card that said "All devices are
          // available / Nobody is waiting" — which the headline four lines above already said, in
          // the same words. Two panels stating one fact is exactly the duplication this surface was
          // built to remove, and the queue has its own lens.
          : [fleetCapacity(), forgottenCard(), substitutionNotice()],
  ];
}

/* ---------------------------------------------------------------- forgetting a device (migration 069) */

/**
 * Who may forget or restore this device. Its own org's admins if it is DEDICATED to them; a fleet
 * operator if it is SHARED — removing a device every tenant can see is a decision about the fleet,
 * not about one org. The server enforces exactly this; drawing the control from the same rule is
 * what keeps the button from being a 403 in waiting.
 */
const mayRemove = (d) => (d?.dedicated ? isOrgAdmin() : isOperator());

/**
 * What the server will accept: a device its agent cannot drive (`OFFLINE`), or one a person or a
 * health check has already withdrawn. Not one its agent can see, not one in use, and not one that is
 * out only because its HOST is away — that one comes back when the host does.
 */
const canForget = (d) => !d?.forgotten && (d?.state === 'OFFLINE'
  || (d?.state === 'QUARANTINED'
    && (d.quarantine?.source === 'operator' || d.quarantine?.source === 'health')));

function askForget(d) {
  const reason = h('input', {
    class: 'field', type: 'text', maxlength: '200', autocomplete: 'off',
    placeholder: 'Why, for the record — sold, returned, replaced…',
  });
  confirmDialog({
    title: `Forget ${deviceName(d)}?`,
    lead: 'It leaves the fleet list and every count. This is for a device that is gone.',
    removesLabel: 'What happens',
    removes: [
      'it is no longer listed, counted or offered to anybody',
      'if its agent ever sees it again, it comes back by itself',
    ],
    keeps: 'Nothing is deleted. Every session that ran on it still names it, and this page still opens.',
    fields: [h('label', { class: 'stack tight' },
      h('span', { class: 'micro', text: 'Reason (optional)' }), reason)],
    confirm: 'Forget device',
    onConfirm: () => forgetDevice(d.id, reason.value.trim()),
  });
}

async function forgetDevice(id, reason) {
  try {
    // AN OBJECT, NOT A STRING. `api` serialises the body itself; handing it JSON text sends a JSON
    // *string*, which the route's schema refuses — so this button answered "body must be object"
    // on every press from the day it shipped until its request was looked at.
    const out = await api(`/v1/devices/${encodeURIComponent(id)}/forget`, {
      method: 'POST', body: reason ? { reason } : {},
    });
    // The API's own sentence. A refusal is one of five different reasons and each has a different
    // next step, so none of them is reworded here.
    toast(out.forgotten ? 'Device forgotten' : 'Nothing changed', out.detail, out.forgotten ? '' : 'warn');
    await refreshDevices();
    if (state.deviceDetail?.id === id) await loadDevice(id);
    render();
  } catch (e) {
    toast('Could not forget the device', e.message, 'bad');
  }
}

async function restoreDevice(id) {
  try {
    const out = await api(`/v1/devices/${encodeURIComponent(id)}/restore`, { method: 'POST' });
    toast(out.restored ? 'Device restored' : 'Nothing changed', out.detail, out.restored ? '' : 'warn');
    await refreshDevices();
    if (state.deviceDetail?.id === id) await loadDevice(id);
    render();
  } catch (e) {
    toast('Could not restore the device', e.message, 'bad');
  }
}

/**
 * The forgotten devices, under the fleet they are no longer part of.
 *
 * LISTED, because a thing that vanishes from every screen cannot be put back by the person who made
 * it vanish — the same gap retiring a host had until it got a list of its own. Nothing here when
 * nothing was forgotten: an empty "Forgotten" heading on every fleet would be a control with no
 * subject.
 */
function forgottenCard() {
  const rows = state.forgotten || [];
  if (!rows.length) return null;
  return card('Forgotten', { class: 'flush' },
    h('p', { class: 'caption', text:
      'Devices somebody said were gone. They are in none of the counts above and their history is '
      + 'kept. One comes back by itself if its agent sees it again.' }),
    h('div', null, rows.map((d) => h('div', { class: 'buildrow' },
      h('span', { class: 'row tight idc' },
        h('span', { class: 'dot' }),
        h('button', { class: 'link', type: 'button', text: deviceName(d),
          onclick: () => go(`#/devices/${d.id}`) })),
      h('span', { class: 'caption', text: [
        `forgotten ${ago(d.forgottenAt)}`,
        d.reason || null,
      ].filter(Boolean).join(' · ') }),
      h('span', { class: 'spacer' }),
      mayRemove(d) ? btn('Restore', 'tiny ghost', () => restoreDevice(d.id)) : null,
    ))),
  );
}

/**
 * The device page's half: say that it was forgotten, or offer to forget it.
 *
 * Two cards and never both. A forgotten device says so FIRST — somebody arrived here from an old
 * session and the device is not in the Fleet they just came from — and carries the way back. A
 * device that could be forgotten carries the offer, and only for somebody the server will let do
 * it; everybody else is told nothing, because there is nothing for them to do.
 */
function forgetCard(d) {
  if (d.forgotten) {
    return card('Forgotten', { aside: pill('Not in the fleet', '', { at: d.forgotten.at }) },
      h('p', { class: 'help', text:
        `Somebody forgot this device ${ago(d.forgotten.at)}${d.forgotten.reason ? ` — ${d.forgotten.reason}` : ''}. `
        + 'It is not listed, counted or offered to anybody. Its history is kept, and it comes back '
        + 'by itself if its agent sees it again.' }),
      mayRemove(d)
        ? h('div', { class: 'row tight mt-lg' }, btn('Restore device', 'primary', () => restoreDevice(d.id)))
        : null,
    );
  }
  if (!canForget(d) || !mayRemove(d)) return null;
  return card('Gone for good?', {},
    h('p', { class: 'help', text:
      'Forgetting takes this device off the fleet list and out of every count. Use it for a '
      + 'device that has been sold, returned or replaced. Nothing is deleted, and it comes back by '
      + 'itself if its agent ever sees it again.' }),
    h('div', { class: 'row tight mt-lg' }, btn('Forget device', 'ghost', () => askForget(d))),
  );
}

function screenDevices() {
  const n = state.devices.length;
  const kind = state.deviceKind;
  const shown = kind === 'all' ? state.devices : state.devices.filter((d) => deviceKindOf(d) === kind);
  // Only offered once there is something to choose between. A filter on a fleet with one kind in it
  // is a control that can only ever produce an empty screen.
  const mixed = new Set(state.devices.map(deviceKindOf)).size > 1;

  return [
    pageHead([{ label: 'Farm' }], 'Devices',
      `${n} device${n === 1 ? '' : 's'} · ${state.available} ready to allocate`),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        mixed
          ? h('div', { class: 'row tight mb-gap' }, DEVICE_KINDS.map(([k, label]) => h('button', {
              class: `levelchip${kind === k ? ' on' : ''}`,
              onclick: () => { state.deviceKind = k; render(); },
            }, k === 'all' ? label : `${label} (${state.devices.filter((d) => deviceKindOf(d) === k).length})`)))
          : null,
        n
          ? (shown.length
              ? h('div', { class: 'autogrid' }, shown.map(deviceCard))
              // Reachable only by filtering, so it says which filter and offers the way back —
              // rather than the "no devices are registered" copy below, which would be a lie.
              : card(null, {}, empty(`No ${kind} devices in this region.`,
                  'Every device here is of the other kind. Clear the filter to see them.')))
          : card(null, {}, empty('No devices are registered in this region yet.',
              'Start a worker and it appears here within a heartbeat.')),
      ),
      h('div', { class: 'rail' }, queueCard(), activityCard()),
    ),
  ];
}

/* --------------------------------------------------------- quarantine: the gated way back */

/**
 * Why this device is out of the pool, in words rather than in an enum.
 *
 * The API sends a source and the reason the farm recorded; this pairs them, because the source is
 * what tells an operator WHERE TO LOOK and the reason alone does not. A handset whose host stopped
 * beating and a handset that failed its own health check both read "Quarantined" on every screen
 * this console has ever had, and they need completely different people to do completely different
 * things.
 */
const QUARANTINE_SOURCE = {
  host:     'Its host was quarantined. It comes back on its own when the host beats again.',
  operator: 'An operator took it out of service.',
  health:   'It failed a health check.',
};

/**
 * A HOST THAT WAS SWITCHED OFF IS NOT A HOST THAT WENT QUIET, and the sentence says which.
 *
 * Both collapse their devices with source `host` (migration 058 made a console Stop do what the
 * silence quarantine always did), so the source cannot tell them apart and the machine-written
 * reason can: `mark_host_down` prefixes it with "its host was stopped". Telling somebody a handset
 * is "quarantined" because a person turned the lab off for the night sends them looking for a fault.
 */
const HOST_STOPPED_SENTENCE = 'Its host is stopped. It comes back on its own when the host is started.';
const hostWasStopped = (d) => d?.quarantine?.source === 'host'
  && /^its host was stopped/i.test(d.quarantine.reason || '');

/** Out of the pool because its HOST is not running — stopped or silent — not for anything it did. */
const hostIsOffFor = (d) => d?.state === 'QUARANTINED' && d.quarantine?.source === 'host';

/**
 * ...and that host is THE FARM'S, so starting it is something this console can offer (D73).
 *
 * A `dedicated` device sits on a machine its own org enrolled. That machine being away is a closed
 * laptop, not a farm that is off, and there is nothing here to start. Without this the "Start
 * host…" beside a phone on a sleeping laptop offered to start the device host — a different
 * machine, at ₹65 an hour, which would not have brought the phone back.
 *
 * Kept apart from `hostIsOffFor` on purpose: that one also withholds Recover, and Recover is just
 * as wrong on a laptop that is not answering as on a farm host that is not.
 */
const farmHostIsOffFor = (d) => hostIsOffFor(d) && !d.dedicated;

/**
 * START THE HOST, FROM WHEREVER SOMEBODY DISCOVERED IT WAS OFF.
 *
 * Found by walking the console with the lab stopped (2026-09-15): Fleet said "Nothing can be
 * allocated — 5 quarantined", Apps said "none are ready" and sent you to the Fleet, the device page
 * offered a recovery the host could not answer, and the only Start button in the product was two
 * clicks deep on Infrastructure › Hosts. Every screen that noticed the problem was a dead end.
 *
 * It opens the SAME confirmation the host card does, from the same snapshot, so the money sentence
 * and the busy state cannot differ by where it was pressed. Anything this cannot resolve to exactly
 * one powerable, not-running host — power not configured, a mismatch, a host already booting — goes
 * to the Hosts page, which already explains each of those in words.
 */
async function startHostFromAnywhere() {
  if (!state.infra.data) {
    await refreshInfra().catch(() => {});
  }
  const data = state.infra.data;
  const hosts = data?.hosts || [];
  const booting = hosts.find((x) => x.power === 'starting' || state.infraPending?.[x.id]);
  const off = data?.capabilities?.power
    ? hosts.filter((x) => x.powerable && x.power !== 'running' && x.power !== 'starting')
    : [];
  if (!booting && off.length === 1) {
    askPower(off[0], 'start');
    return;
  }
  if (booting) toast('Already starting', `${booting.hostname} is booting. Its devices return when it reports in.`);
  go('#/infra/hosts');
}

/**
 * The control a screen offers beside a host-off device: Start for an operator, and for anybody else
 * a sentence, because a member cannot power a machine and a button they cannot press is not a way
 * forward.
 */
function hostOffAction(cls = 'tiny ghost') {
  return isOperator() ? btn('Start host…', cls, () => startHostFromAnywhere()) : null;
}

/**
 * THE BANNER FOR A FARM THAT IS OFF, and only for that. Nothing ready AND at least one device out
 * because its host is not running — a fleet that is merely busy, or quarantined by a health check,
 * needs different advice and gets it from `capacityState`.
 */
function hostOffBanner() {
  const cap = capacityState();
  const off = state.devices.filter(farmHostIsOffFor).length;
  if (cap.ready > 0 || off === 0) return null;
  /**
   * "OFF" IS THE ONE THING THIS CANNOT SAY. These screens do not load the infrastructure snapshot —
   * that query is the Infrastructure page's — so a start may be in flight and unknown here. NOT
   * RUNNING is true in every one of those states, and it is the fact that matters: nothing can be
   * allocated. When the snapshot does happen to be loaded, the more specific sentence is used.
   */
  const moving = (state.infra.data?.hosts || []).find((x) => TRANSITION[x.power]);
  // One device is a singular subject, and the farm has had a one-device host. Written out rather
  // than as a bare plural `s`, because the VERB changes too.
  const many = off !== 1;
  const count = `${off} device${many ? 's' : ''}`;
  return h('div', { class: 'holdbanner idle', role: 'status' },
    h('span', { class: `dot ${moving ? 'warn live' : 'warn'}` }),
    h('span', { class: 'secondary', text: moving?.power === 'starting'
      ? `The device host is starting. ${count} ${many ? 'return' : 'returns'} to the pool when it reports in.`
      : moving?.power === 'stopping'
        ? `The device host is stopping. ${count} ${many ? 'have' : 'has'} left the pool.`
        : `The device host is not running, so nothing can be allocated. ${count} ${many ? 'return' : 'returns'} when it starts.`
          + (isOperator() ? '' : ' Ask an operator to start it.') }),
    h('span', { class: 'spacer' }),
    // Nothing to press while it is already moving — the same rule the host card holds.
    moving ? null : hostOffAction('primary'),
  );
}

/**
 * Release, spelled out.
 *
 * The dialog is deliberately not a yes/no about "recovering the device". The one thing an operator
 * must not believe when they click this is that the device is now available — that is precisely the
 * button ADR-0024 exists to refuse to build — so the copy states what actually happens, in the
 * order it happens, before the confirm.
 */
function askReleaseQuarantine(d) {
  confirmDialog({
    title: 'Release this quarantine?',
    // Steps, not removals (#334). Under the default heading this list read "This will remove: the
    // host is asked to reset the device".
    removesLabel: 'What happens',
    lead: 'This authorises a recovery attempt. It does not make the device available.',
    removes: [
      'the host is asked to reset the device',
      'the device reports a health check when the reset finishes',
      'only a passing check puts it back in the pool',
      'a failure returns it to quarantine, with the new reason',
    ],
    keeps: 'Nothing is handed to a tenant until the check passes.',
    confirm: 'Authorise recovery',
    onConfirm: () => releaseQuarantine(d.id),
  });
}

async function releaseQuarantine(id) {
  try {
    const out = await api(`/v1/devices/${encodeURIComponent(id)}/release-quarantine`, { method: 'POST' });
    // The API's own sentence, not one written here. Two places wording the same guarantee is how a
    // console ends up promising something the control plane does not do.
    toast(out.released ? 'Recovery authorised' : 'Nothing changed', out.detail, out.released ? '' : 'warn');
    // The device as well as the list: the page draws from the detail first (#333).
    await Promise.all([refreshDevices(), loadDevice(id), loadQuarantineLog(id)]);
    render();
  } catch (e) {
    toast('Could not release the quarantine', e.message, 'bad');
  }
}

function askQuarantine(d) {
  const reason = h('input', {
    class: 'input', id: 'q-reason', placeholder: 'e.g. adb keeps dropping mid-session',
    maxlength: '500',
  });
  formDialog({
    title: `Take ${deviceName(d)} out of service?`,
    lead: 'It leaves the allocation pool immediately, and any session on it ends. Getting it back '
      + 'needs a release and a passing health check.',
    fields: [
      h('label', { class: 'stack tight' },
        h('span', { class: 'micro', text: 'Reason' }),
        reason,
        // Required by the API, and the reason it is required is worth saying at the point of entry:
        // the person who finds this device next week has only this sentence to go on.
        h('span', { class: 'caption', text: 'Whoever triages this device next sees only this.' })),
    ],
    submit: 'Quarantine',
    onSubmit: () => quarantineDevice(d.id, reason.value.trim()),
  });
}

/**
 * THROWS RATHER THAN TOASTS. Its only caller is the dialog that asked for the reason, and that
 * dialog says a refusal under the field and stays open (#332). It used to close and toast, so a
 * missing reason cost the person the dialog.
 */
async function quarantineDevice(id, reason) {
  if (!reason) throw new Error('A reason is required. Whoever triages this device next has only this sentence to go on.');
  const out = await api(`/v1/devices/${encodeURIComponent(id)}/quarantine`,
    { method: 'POST', body: { reason } });
  const done = out.quarantined ? 'Device quarantined' : 'Nothing changed';
  toast(done, out.detail, out.quarantined ? '' : 'warn');
  // The device itself as well as the list (#333). The page draws from the detail first, so
  // refreshing only the list left it saying AVAILABLE and offering Start session after the
  // quarantine had gone through.
  await refreshAfterDone(done, () => Promise.all([refreshDevices(), loadDevice(id), loadQuarantineLog(id)]));
  render();
}

/**
 * WHAT AUTHORISING RECOVERY WILL AND WILL NOT DO — one arrow and three crosses.
 *
 * On the page rather than only behind the confirm dialog, which is where it used to live alone.
 * The dialog is read by somebody who has already decided; the page is read by somebody deciding,
 * and this list is the thing that changes the decision. It is also the list most likely to be
 * remembered wrongly — every one of these three crosses is a thing an operator reasonably expects
 * a "release" button to do, and none of them is true (ADR-0024).
 *
 * The DOES row is green and the DOES-NOT rows are red, and the words "one", "not", "not" carry the
 * emphasis rather than the colour: a person who cannot see the difference between the arrow and
 * the cross still reads three sentences that begin "It does not".
 *
 * TWO STORIES, BECAUSE THERE ARE TWO KINDS OF QUARANTINE and only one of them is the operator's to
 * fix. See `hostQuarantineConsequences` below — that distinction was found on the live farm, not
 * in a fixture.
 */
function csqLine(mark, tone, ...body) {
  return h('li', { class: `csq ${tone}` },
    h('span', { class: 'csq-mark', text: mark, 'aria-hidden': 'true' }),
    h('span', { class: 'csq-body' }, ...body));
}

function recoveryConsequences() {
  return h('div', { class: 'consequence' },
    h('p', { class: 'csq-head', text: 'Authorising recovery does one thing' }),
    h('ul', { class: 'csq-list' },
      csqLine('\u2192', 'yes', 'Permits ', h('strong', { text: 'one' }),
        ' recovery attempt: the host restarts the device and runs a health check.'),
      csqLine('\u00d7', 'no', 'It does ', h('strong', { text: 'not' }),
        ' return the device to the pool. Only a passing health check does that.'),
      csqLine('\u00d7', 'no', 'It does ', h('strong', { text: 'not' }),
        ' clear the quarantine note or its history.'),
      csqLine('\u00d7', 'no', 'If the check fails, the device stays out and the failure is recorded below.'),
    ),
    h('p', { class: 'csq-note row tight' },
      h('span', { class: 'dot ok' }),
      'No session can be started on this device until a check passes.'),
  );
}

/**
 * A HOST QUARANTINE IS NOT THE OPERATOR'S TO FIX, and the page used to offer it as though it were.
 *
 * Found on the deployed farm rather than in any fixture. `quarantine_host` takes every device on a
 * silent host out of the pool, and migration 016's `clear_silence_quarantine` puts them back on the
 * host's next beat — automatically, with no button pressed. The page already printed that sentence
 * ("It comes back on its own when the host beats again") and then, directly underneath, offered
 * "Authorise one recovery attempt" above a list explaining that only a health check can return it.
 * Two true sentences that contradict each other, one of them attached to a red button.
 *
 * And the button is worse than redundant here. Releasing sets the device PREPARING and asks its
 * host to reset it — the same host that is not answering, which is the entire reason the device is
 * out. The request reaches nobody, migration 035's timeout fires, and the device is quarantined
 * again with a new reason. An operator would have turned "waiting for a host" into "failed a
 * recovery" and learned nothing.
 *
 * So the action stays — an admin may know the host is coming back, and removing a control an admin
 * might need is the mistake stage 5 exists to correct — but it is DEMOTED out of the solid
 * destructive variant and the copy says what pressing it costs. The deciding fact, when the farm
 * last heard from that host, is put beside it.
 */
function hostQuarantineConsequences(hostLastSeenAt, dedicated = false) {
  return h('div', { class: 'consequence' },
    h('p', { class: 'csq-head', text: 'This one comes back on its own' }),
    h('ul', { class: 'csq-list' },
      csqLine('\u2192', 'yes', 'The device returns to the pool ',
        h('strong', { text: 'automatically' }), ', the moment its host beats again.'),
      csqLine('\u00d7', 'no', 'Authorising recovery does ', h('strong', { text: 'not' }),
        ' speed that up. It asks the host to reset the device \u2014 and this host is not answering, '
        + 'which is why the device is out.'),
      csqLine('\u00d7', 'no', 'An attempt that goes unanswered times out and quarantines the device '
        + 'again, with a new reason. Nothing is learned and the history is longer.'),
    ),
    h('p', { class: 'csq-note row tight' },
      h('span', { class: 'dot ok' }),
      hostLastSeenAt
        ? `The farm last heard from that host ${ago(hostLastSeenAt)}. Nothing to do until that changes.`
        : 'The farm has no heartbeat recorded for that host at all.'),
    /**
     * "Nothing to do until that changes" — and the thing that changes it. The page told an operator
     * to wait for a host and gave them no way to start one (2026-09-15 walkthrough).
     */
    isOperator()
      ? h('div', { class: 'row tight mt-sm' },
        // Start is for the farm's own host. A dedicated device's host is a machine its org
        // enrolled, and the only thing that brings it back is that machine reconnecting (D73).
        dedicated ? null : hostOffAction('primary'),
        btn('View host', 'ghost', () => go('#/infra/hosts')))
      : null,
  );
}

/**
 * Who took this device out, from the audit log rather than from a new API field.
 *
 * `GET /devices/:id` carries the quarantine's reason, time and SOURCE but not its actor — and the
 * actor is already recorded, on the `quarantined` event in the quarantine log this screen loads
 * beside it. Reading it here rather than widening the device payload keeps one writer for that
 * fact. Null while the log is still loading, and null for a quarantine older than the audit log,
 * which is why every caller below has a sentence that works without it.
 */
function quarantineActor(id) {
  const log = state.quarantineLog?.id === id ? state.quarantineLog : null;
  return (log?.events || []).find((e) => e.event === 'quarantined')?.actor || null;
}

/** The card that carries the whole gate: why it is out, and the one action that is offered. */
function quarantineCard(d) {
  const admin = isOrgAdmin();

  if (d.state === 'PREPARING') {
    return card('Recovering', { aside: pill('Preparing', 'warn', { at: d.recovery?.startedAt }) },
      kv([
        ['Recovering from', d.recovery?.fromReason || 'a quarantine recorded before this was kept'],
        ['Started', d.recovery?.startedAt ? `${when(d.recovery.startedAt)} (${ago(d.recovery.startedAt)})` : '\u2014'],
      ]),
      h('p', { class: 'help mt-md', text:
        'Its host has been asked to reset it and report a health check. It becomes available only '
        + 'if the check passes; a failure puts it straight back into quarantine with the new '
        + 'reason. If the host never answers, the farm gives up and quarantines it again.' }),
    );
  }

  if (d.state === 'QUARANTINED') {
    const actor = quarantineActor(d.id);
    const note = d.quarantine?.reason;
    const since = d.quarantine?.at;

    /**
     * ONE SENTENCE, ASSEMBLED FROM WHAT IS ACTUALLY KNOWN. The design's line reads "Taken out by
     * admin@mfarm.local with the note ..." and both halves are optional in real data: a health
     * check has no actor, and a quarantine older than the audit log has neither. Building this as
     * a template with holes would produce "Taken out by with the note" on the fleet's oldest rows,
     * which is exactly the sort of thing that only ever appears on the device somebody is already
     * confused about.
     */
    /**
     * A HOST QUARANTINE'S NOTE RESTATES ITS OWN SOURCE, so it is not shown twice.
     *
     * `quarantine_host` writes both fields from the same fact, so the page read: "Its host was
     * quarantined. It comes back on its own when the host beats again. The note reads 'its host was
     * quarantined: no heartbeat for 90s'." Seen on the live farm; invisible in a fixture, because a
     * fixture's note is one somebody wrote by hand.
     *
     * The rule is about WHO WROTE IT, not about matching the strings: an operator's note and a
     * health check's detail are independent facts and always worth showing; a host quarantine's is
     * machine-derived from the source sentence beside it.
     */
    const derivedNote = d.quarantine?.source === 'host';
    const showNote = Boolean(note) && !derivedNote;

    const took = actor
      ? ['Taken out by ', h('code', { text: actor }), showNote ? ' with the note ' : '.']
      : [(hostWasStopped(d) ? HOST_STOPPED_SENTENCE
        : QUARANTINE_SOURCE[d.quarantine?.source] || 'The farm did not record who took it out.'),
        showNote ? ' The note reads ' : ''];

    /**
     * NO SECOND STATE PILL. The page head already carries "Quarantined", and a card that is red,
     * headed "Out of the pool" and offering a recovery button is not ambiguous about the state —
     * repeating the pill here spent the reader's attention restating what they had just read. The
     * age is the part that was doing work, so the age is what stays.
     */
    return h('section', { class: 'card gate' },
      h('div', { class: 'card-head' },
        h('p', { class: 'card-title',
          text: since ? `Out of the pool since ${day(since)}` : 'Out of the pool' }),
        since ? h('span', { class: 'pill-at', text: ago(since) }) : null),
      h('p', { class: 'help' },
        ...took,
        showNote ? h('q', { text: note }) : null,
        showNote ? '. ' : ' ',
        'The allocator will not hand this device to anybody while it is quarantined.'),
      admin
        ? [
          derivedNote ? hostQuarantineConsequences(d.hostLastSeenAt, d.dedicated) : recoveryConsequences(),
          h('div', { class: 'row tight mt-lg' },
            /**
             * "Release quarantine" describes a state change the operator cannot actually make.
             * Releasing does NOT return the device to the pool — it permits the host one restart
             * and one health check, and only a passing check returns it. The old label promised
             * the outcome; this one names the authorisation, which is the thing being granted.
             *
             * `danger-solid`, and it stays `danger-solid` in the light theme too — see the note
             * under document 05 section 03. A destructive action softened into a quiet variant
             * reads as reversible, and this one authorises a device restart.
             */
            /**
             * The solid variant is for the action that is the right one to take. On a host
             * quarantine it is not — the device comes back on its own — so the same action is
             * offered in the outline variant and named for what it actually is. Kept rather than
             * removed: an admin may know the host is back, and a control an admin might need is
             * not the console's to delete (stage 5).
             */
            /**
             * THE PANEL IS THE CONFIRM — document 05 §03 draws Authorise and Cancel inline, not a
             * modal on top of them.
             *
             * Two documents disagree and the specific one wins: document 06's primitive table says
             * the filled destructive button belongs "only inside a confirm dialog", and §03 puts
             * one on this page. §03 is right, because the panel above IS the confirm surface — it
             * carries the same four consequences the dialog was listing, only larger and without
             * having to be opened. A modal that repeats the list verbatim asks somebody to read it
             * twice and teaches them to skip it the second time.
             *
             * SAFE TO INLINE because of what the action is: releasing authorises ONE reset and one
             * health check. It destroys nothing, it does not return the device to the pool, and the
             * panel says both. A confirm step exists to slow down an irreversible thing, and this
             * is not one.
             */
            derivedNote
              ? btn('Ask for a recovery attempt anyway', 'danger', () => releaseQuarantine(d.id))
              : btn('Authorise one recovery attempt', 'danger-solid', () => releaseQuarantine(d.id)),
            // Cancel leaves the page rather than closing something — there is no overlay to close.
            btn('Cancel', 'ghost', () => go('#/fleet'))),
        ]
        // Said rather than silently absent: a member who cannot find the button should learn why
        // instead of concluding the console has none.
        : h('p', { class: 'caption mt-lg', text: 'Only an owner or an admin can release a quarantine. Releasing authorises one reset and one health check; only a passing check returns the device to the pool.' }),
    );
  }

  if (!admin) return null;
  return card('Take out of service', {},
    h('p', { class: 'help', text:
      'Quarantining removes this device from allocation immediately and ends any session on it. '
      + 'Use it when the device itself is the problem \u2014 a test that fails is not.' }),
    h('div', { class: 'row tight mt-lg' },
      btn('Quarantine device', 'danger', () => askQuarantine(d))),
  );
}

/** Who did what to this device, and what it proved. Section 30's audit, read back. */
const QUARANTINE_EVENT = {
  quarantined:       { tone: 'bad',  verb: 'Quarantined' },
  released:          { tone: 'warn', verb: 'Quarantine released — recovery authorised' },
  recovered:         { tone: 'ok',   verb: 'Recovered — health check passed, back in the pool' },
  'recovery-failed': { tone: 'bad',  verb: 'Recovery failed — quarantined again' },
};

function quarantineHistoryCard(id) {
  const log = state.quarantineLog?.id === id ? state.quarantineLog : null;
  const events = log?.events || [];
  return card('Quarantine history', {},
    events.length
      ? timeline(events.map((e) => {
          // A device its HOST gave back ran no health check, so it does not say it passed one
          // (#330, migration 071). The reason says which way the host came back.
          const meta = e.event === 'recovered' && e.source === 'host'
            ? { tone: 'ok', verb: 'Back in service — its host returned' }
            : QUARANTINE_EVENT[e.event] || { tone: '', verb: e.event };
          // The actor on a release, the reason on everything else. A release has no reason of its
          // own — the reason it names is the one it is recovering FROM, and showing that here would
          // read as a second quarantine.
          const note = e.event === 'released'
            ? `${e.actor ? `by ${e.actor}` : 'by an operator'}${e.fromReason ? ` · from: ${e.fromReason}` : ''}`
            : (e.reason || '');
          return { tone: meta.tone, title: meta.verb, note: `${ago(e.occurredAt)}${note ? ` · ${note}` : ''}` };
        }))
      : (log?.loaded
          ? empty('Nothing has happened to this device.', 'Quarantines, releases and recovery outcomes appear here.')
          : h('p', { class: 'help', text: 'Loading…' })),
  );
}

/* ------------------------------------------------------------------ screen: device detail */

/**
 * WHICH OF THE THREE RESETS THIS DEVICE HAS — ADR-0012's distinction, said in one line.
 *
 * The three are mutually exclusive and they are not interchangeable: a snapshot restore returns the
 * whole disk, a session reset clears app state, and an install reset only removes what was
 * installed. "This device resets" is not the useful sentence; which one it does is, because it
 * decides what the next tenant inherits.
 *
 * Reported as absent rather than assumed, because a device with none of the three is a real and
 * important thing to see: it is never handed out (`workers.ts` registers it OFFLINE), and this row
 * is where an operator finds out why.
 */
const RESET_STORY = {
  'snapshot-reset': 'snapshot-reset',
  'session-reset': 'session-reset',
  'install-reset': 'install-reset',
};
function resetStory(d) {
  const found = Object.keys(RESET_STORY).filter((c) => (d.capabilities || []).includes(c));
  if (!found.length) return 'none declared';
  // More than one is a device describing itself in a way ADR-0012 says cannot be true. Shown rather
  // than resolved by picking a favourite: the console is not the place that decides which reset a
  // device really has.
  return found.join(' + ');
}

/**
 * HOW OLD IS WHAT THIS ROW IS TELLING YOU — D2.
 *
 * "Screen: not reported" was filed as a worker defect. It is not: the agent has read a handset's
 * panel with `wm size` / `wm density` since 2026-08-24 and cannot register one without a geometry.
 * The farm's SM-S918B shows nothing because its row has not been written since its host last beat
 * on 2026-08-29 — nine days of the console saying "not reported" about a question nobody had asked
 * the device in over a week.
 *
 * A SILENT HOST AND A DEVICE THAT REPORTS NOTHING ARE OPPOSITE PROBLEMS: one is fixed by plugging a
 * machine back in, the other by looking at the device. A blank field cannot tell them apart, so
 * this says which one it is wherever a field is blank.
 *
 * The threshold is the FARM'S OWN definition of a host that is not beating (90s, `HOST_SILENCE`),
 * not a number invented here — the same fact the reaper acts on, so the console cannot disagree
 * with the scheduler about whether a host is present.
 */
const HOST_SILENT_MS = 90_000;
function heardFrom(d) {
  if (!d?.hostLastSeenAt) return null;
  const age = Date.now() - new Date(d.hostLastSeenAt).getTime();
  if (!Number.isFinite(age) || age < HOST_SILENT_MS) return null;
  return `last heard from this device ${ago(d.hostLastSeenAt)}`;
}

/** `1440 x 3088`, from the device's own report and never from the profile table (ADR-0016). */
function screenSize(d) {
  const sc = d.screen;
  return sc?.width && sc?.height ? `${sc.width} \u00d7 ${sc.height}` : 'not reported';
}

/**
 * A DEVICE WHOSE RESET BUDGET IS SPENT — D21, and until now the console could not see this at all.
 *
 * Migration 032 has carried `resetEscalation` on both projections since it shipped. Nothing rendered
 * it anywhere except the Health line added for D1, and NOT on this page — the one somebody opens to
 * do something about a device. So a device sat on `RESTORING` forever, the fleet quietly lost a
 * slot, and the only way back was `curl`: recovering `cf-4` twice on 2026-09-05 needed exactly that.
 *
 * IT IS NOT A QUARANTINE AND MUST NOT LOOK LIKE ONE. The device stays CLEANING on purpose — 032 is
 * explicit that quarantining would ALSO stop the reset offers that are the only thing which could
 * fix it. So this is its own panel, in the same amber register the console uses for "read this
 * before you look at anything else", and it says the one thing the state pill cannot: that nothing
 * is coming unless somebody acts.
 *
 * ADMIN ONLY, because `clear-reset-escalation` is an admin route and a member pressing it gets a
 * 403 — the same gate device detail already puts on the quarantine recovery directly below.
 */
function resetEscalationCard(d) {
  const esc = d.resetEscalation;
  if (!esc?.at) return null;
  const admin = isOrgAdmin();

  return h('section', { class: 'card gate waiting mb-gap' },
    h('div', { class: 'card-head' },
      h('p', { class: 'card-title', text: 'Out of the pool — its reset gave up' }),
      h('span', { class: 'pill-at', text: ago(esc.at) })),
    h('p', { class: 'help' },
      esc.reason || 'The farm stopped retrying this device\u2019s reset.',
      esc.attempts ? ` It was attempted ${esc.attempts} time${esc.attempts === 1 ? '' : 's'}.` : ''),
    /**
     * WHY IT STILL SAYS `CLEANING`, said here rather than left as a contradiction between this card
     * and the state pill six lines above it.
     */
    h('p', { class: 'caption mt-sm', text: 'The device still reads CLEANING because it is not clean — it may hold the last session\u2019s data, so the farm will not hand it to anybody. It is not quarantined: quarantining would also stop the resets that are the only thing which could fix it.' }),
    /**
     * A SILENT HOST IS A DIFFERENT STORY, and worth naming here because migration 038 makes it a
     * different one going forward. An escalation recorded while the host was away is about the
     * outage, not about the device.
     */
    h('p', { class: 'caption mt-sm', text: 'Nothing will be offered to it until somebody resumes recovery. A reset that will genuinely never work escalates again on the next attempt, so this is safe to press once and watch.' }),
    admin
      ? h('div', { class: 'row tight mt-lg' },
          btn('Resume recovery', 'primary', () => askResumeRecovery(d)))
      : h('p', { class: 'caption mt-lg', text: 'Resuming recovery needs an admin.' }),
  );
}

/**
 * Behind a dialog, like every other write on this page — and the consequences are the API’s own,
 * not a second description of them written here.
 */
function askResumeRecovery(d) {
  confirmDialog({
    title: `Resume recovery for ${deviceName(d)}?`,
    // Steps, not removals, like releasing a quarantine (#334).
    removesLabel: 'What happens',
    lead: 'This puts the device back in the queue for a reset. It does not make it available.',
    removes: [
      'the reset budget is returned to full',
      'the next heartbeat offers this device a reset again',
      'only a completed reset puts it back in the pool',
      'a reset that fails again escalates it again, with a fresh count',
    ],
    keeps: 'Nothing is handed to a tenant until a reset completes.',
    /**
     * NAMES WHAT IS BEING GRANTED, not what the button behind it said. The quarantine dialog does
     * the same thing for the same reason — "Release quarantine" described a state change the
     * operator cannot make, and this one would just repeat the panel's own label back. What is
     * actually authorised here is one more trip through the reset queue.
     */
    confirm: 'Queue a reset',
    onConfirm: () => resumeRecovery(d.id),
  });
}

async function resumeRecovery(id) {
  try {
    const out = await api(`/v1/devices/${encodeURIComponent(id)}/clear-reset-escalation`, { method: 'POST' });
    // The API’s sentence, not one written here — two places wording one guarantee is how a console
    // ends up promising something the control plane does not do.
    toast(out.cleared ? 'Recovery resumed' : 'Nothing changed', out.detail, out.cleared ? '' : 'warn');
    await refreshDevices();
    await loadDevice(id);
    render();
  } catch (e) {
    toast('Could not resume recovery', e.message, 'bad');
  }
}

function screenDevice(id) {
  /**
   * THE DETAIL READ FIRST, THE POLL ROW AS A FALLBACK.
   *
   * `state.devices` comes from `GET /v1/devices`, whose projection did not carry `last_reset_at` —
   * so this screen's "Last reset" row read "not reported" on every device in the fleet for as long
   * as it had existed, and looked like a farm that had never reset anything rather than like a
   * field the list does not send. That one is in the list now (D1); `hostLastSeenAt` and
   * `resetAttempts` are still detail-only and would have arrived the same way.
   *
   * Merged rather than swapped, so navigation paints the name, the state and the quarantine reason
   * from the poll immediately and the four detail-only fields fill in a moment later. A skeleton
   * over facts already in hand would be slower for no gain.
   */
  const polled = deviceById(id);
  const fetched = state.deviceDetail?.id === id ? state.deviceDetail.device : null;
  const d = fetched || polled ? { ...(polled || {}), ...(fetched || {}) } : null;

  if (!d) {
    // Only once the detail read has answered. Before that this is an unknown id on a page that has
    // not finished loading, and "not in this fleet" is a much stronger claim than the console can
    // make yet.
    if (!state.deviceDetail?.loaded) {
      return [
        pageHead([{ label: 'Fleet', to: '#/fleet' }], 'Device', null),
        card(null, {}, h('p', { class: 'help', text: 'Loading\u2026' })),
      ];
    }
    return [
      pageHead([{ label: 'Fleet', to: '#/fleet' }], 'Device', null),
      card(null, {}, empty('That device is not in this fleet.',
        'It may have been evicted, or it belongs to another org \u2014 the API answers those the same way, on purpose.')),
    ];
  }
  const st = DEVICE_STATE[d.state] || { label: d.state, tone: '', note: '' };
  const inPool = d.state === 'READY';

  return [
    pageHead(
      [{ label: 'Fleet', to: '#/fleet' }, { label: 'Device' }],
      deviceName(d),
      null,
      h('div', { class: 'row tight' },
        pill(st.label, st.tone, { live: inPool, title: st.note }),
        inPool ? btn('Start session', 'primary', () => startSession(d)) : null,
        inPool && state.apps.length
          ? btn('Start with a build…', 'ghost', () => startWithBuild(d))
          : null,
      ),
    ),
    /**
     * IDENTITY UNDER THE NAME, in the farm's own vocabulary and in one line.
     *
     * A class badge, then `<short id> · <tier> · <region>`. The short id is what appears in a log
     * line and in a support message, so it is the half of the uuid worth showing at a glance; the
     * whole of it is a click away in Metadata, where it can be copied.
     */
    h('div', { class: 'ident' },
      h('span', { class: 'badge', text: d.tier === 'physical' ? 'Real device' : 'Virtual device' }),
      h('span', { class: 'mono', text: `${String(d.id).slice(0, 8)} \u00b7 ${d.tier} \u00b7 ${d.region}` }),
    ),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        // FIRST, above the metadata. A device that is out of the pool has exactly one thing a
        // person opened this screen to find out, and it is not its OS version.
        // Above the quarantine card: a device can only be in one of the two states, and this is the
        // one nothing else in the console has ever been able to show.
        resetEscalationCard(d),
        // A forgotten device says so before anything else it has to say; see `forgetCard`.
        d.forgotten ? forgetCard(d) : null,
        quarantineCard(d),
        d.forgotten ? null : forgetCard(d),
        card('Metadata', {},
          kv([
            ['Platform', `${d.platform} ${d.osVersion}`],
            /**
             * D2 — and here the staleness is one row away from "Host last seen" below, which is
             * exactly why it was so easy to read "not reported" as a fact about the device. Said in
             * place, because a reader looking at a blank geometry should not have to notice a
             * timestamp four rows down and do the subtraction themselves.
             */
            ['Screen', heardFrom(d) && screenSize(d) === 'not reported'
              ? `not reported — ${heardFrom(d)}`
              : screenSize(d), true],
            ['Reset story', resetStory(d), true],
            ['Tier', d.tier],
            ['Region', d.region],
            /**
             * THE HOST'S BEAT, NOT THE DEVICE'S. Named for what it measures — a device can be
             * unplugged from a host that is beating perfectly, and the row would then be
             * reassuring about the wrong machine.
             *
             * The design package puts `Host lab-host-02` beside this and that field is
             * deliberately absent (ADR-0026): a hostname is a stable identifier that maps the
             * farm's topology and confirms which of your devices sit beside somebody else's,
             * while a timestamp only sharpens a fact the tenant can already infer from the
             * device going OFFLINE.
             */
            ['Host last seen', d.hostLastSeenAt ? `${ago(d.hostLastSeenAt)} (${when(d.hostLastSeenAt)})` : 'never'],
            ['Dedicated', d.dedicated ? 'yes \u2014 reserved to this org' : 'no \u2014 shared pool'],
            // Relative first, absolute in the bracket — the same order as the row above it. A
            // person reads "9d ago" and stops; the timestamp is there for whoever is correlating
            // this with a log, and putting it first made two adjacent rows read in two directions.
            ['Last reset', d.lastResetAt ? `${ago(d.lastResetAt)} (${when(d.lastResetAt)})` : 'not reported'],
          ]),
          h('p', { class: 'micro mt-lg', text: 'Device id' }),
          h('div', { class: 'mt-xs' }, copyrow(d.id)),
        ),
        card('Capabilities', {},
          h('div', { class: 'caps' },
            KNOWN_CAPS.map((c) => chip(c, (d.capabilities || []).includes(c))),
            (d.capabilities || []).filter((c) => !KNOWN_CAPS.includes(c)).map((c) => chip(c, true)),
          ),
          /**
           * THIS SENTENCE WAS FALSE FOR A DAY. It used to end "it is why a control that needs it is
           * missing", which described the rail before stage 5 — and stage 5 made those controls
           * visible and struck through instead of removing them, so the explanation on this page
           * went on pointing at an absence that no longer happens. A caption about another screen
           * is a claim about another screen, and it goes stale silently when that screen changes.
           */
          h('p', { class: 'caption mt-md', text: 'Struck-through capabilities are declared absent by the device. A control that depends on one is visible and disabled in the session rail, never removed \u2014 so the rail can say why it will not work.' }),
        ),
      ),
      h('div', { class: 'rail' },
        quarantineHistoryCard(d.id),
        /**
         * ITS OWN CARD, and it says when it works.
         *
         * This url used to sit at the bottom of Metadata with no note, on a page whose whole
         * purpose is a device that is out of the pool — so the one screen most likely to be read
         * about a quarantined device offered a WebDriver endpoint and said nothing about the fact
         * that it cannot currently reach this device. The endpoint is the farm's, not the
         * device's: it stays correct, it just has nothing to hand out.
         */
        card('WebDriver endpoint', {},
          copyrow(webdriverUrl()),
          h('p', { class: 'caption mt-xs' },
            inPool
              ? 'Authenticate with an org API key as the user half: '
              : 'This device is not allocatable, so a session naming its class will queue rather than start here. Authenticate with an org API key as the user half: ',
            h('code', { text: `https://<api-key>@${location.host}/wd/hub` }),
          )),
        activityCard((a) => a.deviceId === d.id)),
    ),
  ];
}

/* ------------------------------------------------------------------ the live device connection */

/**
 * Whether the data-plane token on this session detail can still open a connection (#339).
 *
 * A TOKEN LIVES 120 SECONDS (`DEFAULT_TTL_SECONDS`, apps/api/src/tokens.ts), and a session detail
 * outlives it easily. Leaving the cockpit closes the socket; coming back renders BEFORE the route
 * has fetched the session again, so `screenCockpit` handed `ensureLive` the detail from the last
 * visit — twenty minutes old in the exploratory test — and the worker refused it: "Session token
 * rejected", with logcat, screenshots and the Inspector all dead until somebody pressed Try again.
 * `ensureLive` is idempotent, so the fresh detail that landed a moment later never replaced it.
 *
 * Declining here costs nothing: the route load and the five-second poll both fetch the detail
 * again, and the next render opens the connection with that token. Fifteen seconds of margin
 * cover the request, the upgrade and a slow `hello`.
 */
function tokenStillGood(sess, now = Date.now()) {
  const lifeMs = (sess?.dataPlane?.expiresInSeconds ?? 120) * 1000;
  return typeof sess?.fetchedAt === 'number' && now - sess.fetchedAt < lifeMs - 15_000;
}

/**
 * Open — or reuse — the viewer for a session.
 *
 * Idempotent, because both the bring-up screen and the cockpit call it on every render and a render
 * happens every five seconds. Re-opening a working connection would restart the negotiation under
 * someone's finger.
 *
 * The connection deliberately OUTLIVES the bring-up screen: the same socket that proves the device
 * is up is the one the cockpit then draws from, so arriving at the cockpit does not mean waiting for
 * a second negotiation to show the first frame.
 */
export function ensureLive(sess) {
  if (!sess?.dataPlane || !LIVE_SESSION_STATES.has(sess.state)) return null;
  if (state.live && state.live.sessionId === sess.id) return state.live;
  // NEVER DIAL WITH A TOKEN THAT HAS EXPIRED (#339). See `tokenStillGood`.
  if (!tokenStillGood(sess)) return null;
  if (state.live) closeLive();

  const url = sess.dataPlane.browserEndpoint;
  if (!url) {
    // Configuration, not a device fault, and worth naming exactly: `hosts.endpoint` is where a
    // program on the farm's network dials, and a browser cannot use it.
    state.liveState = 'unrouted';
    // Defensive only. The API composes a same-origin `/dp/<hostId>` when nothing is configured, so
    // there is no ordinary path to this branch any more — it fires only for a control plane older
    // than that change, or a response that lost the field in transit. The old copy blamed an unset
    // DATA_PLANE_PUBLIC_BASE, which is now the NORMAL configuration and no longer a fault.
    state.liveDetail = 'This session came back without a browser route to the data plane, so nothing can stream. Check the control plane version and that the ingress proxies /dp/*.';
    return null;
  }

  const live = new LiveSession({
    url,
    token: sess.dataPlane.token,
    iceServers: sess.ice?.iceServers,
    onState: (s, detail) => {
      const was = state.liveState;
      state.liveState = s;
      state.liveDetail = detail || null;
      // A notice about a connection that has since come back is no longer true (#345): "Session
      // token rejected" stayed up beside a device that had reconnected and was streaming.
      if (ATTACHED.has(s) && !ATTACHED.has(was)) clearToast(DEVICE_NOTICE);

      /**
       * THE LOG FOLLOWS BY DEFAULT. Opening a device and finding an empty pane with a "Follow"
       * button gets the default backwards: a log is for watching something happen, and the moment
       * worth seeing is usually the one just before you thought to press start. Everything that
       * scrolled past while the pane sat idle is simply gone — logcat here is a live stream, not a
       * buffer that gets replayed.
       *
       * Keyed on ATTACHED rather than on video: the log rides the data-plane socket, so it works on
       * a device whose screen never publishes at all — which is exactly the device someone most
       * needs a log from.
       *
       * `paused` is the person's own decision and outranks this. Without it, every reconnect and
       * every state change would restart a stream they deliberately stopped.
       */
      if (ATTACHED.has(s) && !state.log.streaming && !state.log.paused) {
        live.startLogcat();
        state.log.streaming = true;
      }

      scheduleRender();
    },
    onStream: (stream) => { state.liveStream = stream; scheduleRender(); },
    onLog: (lines) => {
      for (const raw of lines) state.log.lines.push(parseLogLine(raw));
      // Bounded in the browser too, and for the same reason it is bounded in the worker: a device
      // left logging overnight must not grow this tab until it is killed.
      if (state.log.lines.length > 5000) state.log.lines.splice(0, state.log.lines.length - 5000);
      paintLog();
    },
    onScreenshot: (shot) => {
      state.shots.unshift({ ...shot, url: `data:${shot.contentType};base64,${shot.data}`, kept: 'pending' });
      if (state.shots.length > 12) state.shots.pop();
      // A worker older than #336 keeps nothing and never says so: no answer is "not kept", in words.
      setTimeout(() => onScreenshotKept(sess.id, { id: shot.id, artifactId: null, message: 'this device’s worker does not keep captures yet', late: true }),
        SHOT_KEEP_WAIT_MS);
      scheduleRender();
    },
    // The worker stored it with the session's evidence, or could not (#336). Stored: it is in the
    // evidence above from now on, and leaves this tab's list so it is not shown, or counted, twice.
    onScreenshotKept: (k) => onScreenshotKept(sess.id, k),
    // One device notice at a time, keyed so it can be taken down when the connection recovers.
    onNotice: (message) => toast('Device', message, 'warn', { key: DEVICE_NOTICE }),
    onInspectPick: (x, y) => inspectPick(x, y),
  });
  live.sessionId = sess.id;
  state.live = live;
  state.liveStream = null;
  state.liveState = 'connecting';
  state.liveDetail = null;
  live.connect();

  // The stats sampler runs inside LiveSession; this is what moves its numbers onto the page. It is
  // a paint, not a render: rebuilding the cockpit once a second would drop taps (see `render`).
  if (state.liveStatsTimer) clearInterval(state.liveStatsTimer);
  state.liveStatsTimer = setInterval(() => {
    if (!state.live) return;
    state.liveStats = state.live.stats;
    paintVitals();
  }, 1000);
  return live;
}

/** The key every data-plane notice shares, so a newer one replaces an older one (#345). */
const DEVICE_NOTICE = 'device-notice';

function closeLive() {
  state.live?.close();
  state.live = null;
  state.liveStream = null;
  state.liveState = 'idle';
  state.liveDetail = null;
  // `streaming` and `paused` reset with the connection: a new device starts following again, and a
  // pause on the last one is not an instruction about this one.
  // A new connection empties the buffer and keeps the reader's level chips — they are a choice, not state of the stream.
  state.log = { lines: [], filter: '', levels: state.log.levels || { E: true, W: true, I: true, D: false }, follow: true, dropped: 0, streaming: false, paused: false };
  state.shots = [];
  state.inspect = { on: false, nodes: [], picked: null, at: null, loading: false, error: null };
  clearTimeout(state.still?.timer);
  clearTimeout(state.still?.settle);
  state.still = { url: null, seq: 0, takenAt: null, tried: false, loading: false, again: false, error: null, secure: false, w: 0, h: 0, caps: [], device: null, timer: null };
  // The panel goes with the connection. Keeping it would re-show the last frame of a device
  // somebody else now holds, which is a stale screen presented as a live one.
  state.stage = null;
  if (state.liveStatsTimer) clearInterval(state.liveStatsTimer);
  state.liveStatsTimer = null;
}

/**
 * Put the stream into whichever <video> is on the page now.
 *
 * Called on every render because `render()` replaces the DOM wholesale, so the element that had the
 * stream a moment ago is gone. `srcObject` is a property, never an attribute, so this cannot be
 * expressed in the element builder.
 */
function attachVideo() {
  const video = state.stage?.video;
  if (!video || !state.liveStream) return;
  if (video.srcObject !== state.liveStream) {
    // A property, not an attribute. Autoplay of a stream with an audio track is blocked unless the
    // element is muted, and `h()` writes unknown props with setAttribute — which browsers honour at
    // parse time but not reliably on an element created after the fact.
    video.muted = true;
    video.srcObject = state.liveStream;
    video.play?.().catch(() => { /* autoplay is muted, so this only fires on a detached element */ });
    state.live?.attachInput(video);
  }
}

/* ------------------------------------------------------------------ the launch screen */

/**
 * Device PROFILES rather than individual devices.
 *
 * `POST /v1/sessions` names a region, a platform and a tier — the allocator chooses which physical
 * device, atomically, and there is no field for "that one". Listing individual devices to click
 * would therefore be a control that does not exist. Grouping identical devices into a profile says
 * exactly what the API accepts, and it is also how a person thinks about it: they want an Android
 * 17 phone, not serial number two.
 */
function deviceProfiles() {
  const by = new Map();
  for (const d of state.devices) {
    const key = `${d.platform}|${d.tier}|${d.region}|${d.model}|${d.osVersion}`;
    let p = by.get(key);
    if (!p) {
      p = {
        key, platform: d.platform, tier: d.tier, region: d.region,
        model: d.model, osVersion: d.osVersion,
        total: 0, free: 0, coming: 0, devices: [],
        // The INTERSECTION, not the union: a profile can only promise what every device in it can
        // do, because the allocator may hand over any of them.
        capabilities: null,
      };
      by.set(key, p);
    }
    p.total += 1;
    if (d.state === 'READY') p.free += 1;
    // COMING BACK vs NEVER COMING BACK, and the distinction is the whole point of counting twice.
    // A device someone else is using frees up on its own; a quarantined or offline one does not,
    // and calling it "busy" invites a tester to wait for something that is never arriving.
    else if (BUSY_STATES.has(d.state)) p.coming += 1;
    p.devices.push(d);
    const caps = d.capabilities || [];
    p.capabilities = p.capabilities === null ? [...caps] : p.capabilities.filter((c) => caps.includes(c));
  }
  return [...by.values()].sort((a, b) => b.free - a.free || a.model.localeCompare(b.model));
}

function profileRow(p) {
  const picked = state.launch.profileKey === p.key;
  const live = (p.capabilities || []).includes('screen-stream');
  return h('button', {
    class: `pickrow${picked ? ' picked' : ''}`,
    onclick: () => { state.launch.profileKey = p.key; render(); },
  },
    // A frame at 40px, drawn from a representative device in the class. Every device in a profile
    // row shares a panel and a profile, which is exactly what the frame is derived from — so any of
    // them draws the same shape, and the row shows you what you are choosing.
    deviceThumb(p.devices[0], 44),
    h('span', { class: 'pick-main' },
      h('span', { class: 'pick-title', text: deviceName(p.devices[0]) }),
      h('span', { class: 'pick-sub mono', text: `${p.platform} ${p.osVersion} · ${p.tier} · ${p.region}` }),
    ),
    h('span', { class: 'pick-side' },
      /**
       * A FRACTION, NOT A BARE COUNT.
       *
       * "3 free" answers "can I get one" and nothing else. "3 of 4" also answers "is this farm
       * nearly full", which is the question behind it and the one that decides whether somebody
       * starts now or waits — the denominator is not decoration.
       */
      p.free
        ? pill(`${p.free} of ${p.total} free`, 'ok', { dot: false })
        : p.coming
          ? pill(`${p.coming} of ${p.total} busy`, 'warn', { dot: false })
          // Nothing free and nothing on its way back. Said in the strongest terms the row has,
          // because picking this profile queues a session that will never be served.
          : pill(`${p.total} unavailable`, 'bad', { dot: false }),
      live ? null : h('span', { class: 'caption', text: 'no live view' }),
    ),
  );
}

function buildPickRow(a) {
  const picked = state.launch.appId === a.id;
  return h('button', {
    class: `pickrow${picked ? ' picked' : ''}`,
    onclick: () => { state.launch.appId = a.id; render(); },
  },
    h('span', { class: 'pick-main' },
      h('span', { class: 'pick-title', text: a.label || a.packageName }),
      h('span', { class: 'pick-sub mono', text: `${a.packageName} · ${a.versionName || '—'} · ${bytes(a.sizeBytes || 0)}` }),
    ),
    h('span', { class: 'pick-side' }, h('span', { class: 'caption', text: ago(a.createdAt) })),
  );
}

function screenLaunch() {
  const profiles = deviceProfiles();

  // One profile is the normal case on a small farm, and making someone click the only option
  // before the button turns on is a step that teaches nothing. Chosen here rather than in state
  // setup because the list arrives with the fleet, after the screen first renders.
  if (!state.launch.profileKey && profiles.length === 1) state.launch.profileKey = profiles[0].key;

  const profile = profiles.find((p) => p.key === state.launch.profileKey) || null;
  const app = state.apps.find((a) => a.id === state.launch.appId) || null;

  /**
   * Only meaningful once a profile is actually chosen.
   *
   * This used to be `!app || (profile?.capabilities || []).includes('app-install')`, which is false
   * whenever NOTHING IS SELECTED — so picking a build and not yet a device produced "These devices
   * do not declare app-install", a flat statement about the hardware that was untrue. The farm's
   * devices declare it; the person simply had not clicked one yet. An error message that blames the
   * fleet for the reader's next step is worse than no message.
   */
  const canInstall = !app || !profile || (profile.capabilities || []).includes('app-install');
  const ready = Boolean(profile) && canInstall;

  return [
    pageHead(
      [{ label: 'Farm' }],
      'Launch a device',
      app
        ? `Launching ${app.label || app.packageName} ${app.versionName || ''} on ${profile ? profile.model : 'a device'}`.replace(/\s+/g, ' ')
        : 'Pick a device. Add a build if you want one installed before you get there.',
      h('div', { class: 'row tight' },
        profile && !profile.free
          ? h('span', { class: 'caption', text: profile.coming
              ? 'nothing free — you will be queued'
              : 'no device here can be scheduled — a session would wait forever' })
          : null,
        btn(ready ? 'Start' : 'Pick a device', 'primary lg', () => ready && startLaunch(), { disabled: !ready }),
      ),
    ),

    h('div', { class: 'launchgrid' },
      card('Build', {
        aside: btn('Upload an APK', 'tiny ghost', () => go('#/apps')),
      },
        h('div', { class: 'picklist' },
          h('button', {
            class: `pickrow${state.launch.appId === null ? ' picked' : ''}`,
            onclick: () => { state.launch.appId = null; render(); },
          },
            h('span', { class: 'pick-main' },
              h('span', { class: 'pick-title', text: 'No build' }),
              h('span', { class: 'pick-sub', text: 'Just the device, in its clean state' }),
            ),
          ),
          state.apps.map(buildPickRow),
        ),
        !state.apps.length
          ? h('p', { class: 'caption mt-sm', text: 'No builds uploaded yet. A device on its own is still useful — you can install one from the cockpit later.' })
          : h('p', { class: 'caption mt-sm', text: 'Installed for this session only. Releasing the device resets it to a clean state and removes it.' }),
        app ? h('label', { class: 'row tight mt-md checkline' },
          h('input', {
            type: 'checkbox',
            checked: state.launch.launchAfterInstall,
            onchange: (e) => { state.launch.launchAfterInstall = e.target.checked; },
          }),
          h('span', { class: 'secondary', text: 'Open the app once it is installed' }),
        ) : null,
      ),

      card('Device', { aside: h('span', { class: 'caption', text: `${state.available} of ${state.devices.length} free` }) },
        profiles.length
          ? h('div', { class: 'picklist' }, profiles.map(profileRow))
          : empty('No devices are registered.', 'A worker has to register a host before anything can be launched. Check Health.'),
        /**
         * The same fact as the device card's note, in the place a person is choosing.
         *
         * It said "the allocator picks a free device matching this profile", which names a
         * component and a grouping the reader never asked about. The constraint it is really
         * stating — you are choosing a KIND of device, not a particular one — is worth keeping,
         * because it is what makes the substitution notice at handover unsurprising rather than a
         * broken promise.
         */
        h('p', { class: 'caption mt-sm', text: 'You are choosing a kind of device, not a particular one — the farm hands over whichever of them is free.' }),
        !canInstall
          ? h('p', { class: 'help mt-sm', text: `This profile does not declare app-install, so the API would refuse to install ${app?.packageName ?? 'a build'} on it. Choose “No build”, or another profile.` })
          : null,
      ),
    ),

    card('Advanced', {},
      h('div', { class: 'row tight' },
        h('span', { class: 'micro', text: 'Lease' }),
        h('select', {
          class: 'field narrow',
          onchange: (e) => { state.launch.ttlMinutes = Number(e.target.value); },
        }, [15, 30, 60, 120, 240].map((m) => h('option', {
          value: String(m), selected: state.launch.ttlMinutes === m, text: `${m} minutes`,
        }))),
        h('span', { class: 'caption', text: 'The reaper releases the device when the lease expires, whether or not anyone is watching.' }),
      ),
    ),
  ];
}

/* ------------------------------------------------------------------ bring-up */

/**
 * Start a session and go and watch it come up.
 *
 * The navigation happens on the FIRST answer, queued or not, because a queued session is a real
 * session holding a real place in line — sending someone back to the picker to try again is how two
 * devices get allocated to one person.
 */
async function startLaunch() {
  const profiles = deviceProfiles();
  const profile = profiles.find((p) => p.key === state.launch.profileKey);
  if (!profile) return;
  const appId = state.launch.appId;

  try {
    const out = await api('/v1/sessions', {
      method: 'POST',
      body: {
        region: profile.region,
        platform: profile.platform,
        tier: profile.tier,
        ttlMinutes: state.launch.ttlMinutes,
        // Asked for only when a build is going to be installed. Demanding it unconditionally would
        // make a device that can stream but not sideload unschedulable for someone who only wants
        // to look at it.
        ...(appId ? { requireCapabilities: ['app-install'] } : {}),
      },
    });
    state.bringup = {
      sessionId: out.session.id,
      appId,
      launchAfter: state.launch.launchAfterInstall,
      install: null,
      launch: null,
      error: null,
      startedAt: Date.now(),
    };
    await Promise.all([refreshDevices(), refreshSessions()]);
    go(`#/launch/${out.session.id}`);
  } catch (err) {
    toast('Could not start a session', err.message, 'bad');
  }
}

/**
 * Follow one session from allocation to a usable device.
 *
 * A loop rather than a chain of callbacks because every step here is genuinely a poll: the control
 * plane cannot dial a worker, so "is it installed yet" has exactly one honest answer shape — ask
 * again. It exits when the session is usable, when something fails, or when the person navigates
 * away.
 */
export async function watchBringup(sessionId) {
  if (!state.bringup || state.bringup.sessionId !== sessionId) {
    // A reload, or a link someone was sent. Rejoin rather than allocate: the session already exists.
    state.bringup = { sessionId, appId: null, launchAfter: false, install: null, launch: null, error: null, startedAt: Date.now() };
  }
  const b = state.bringup;

  const deadline = Date.now() + 15 * 60_000;
  while (state.route.name === 'launching' && state.route.id === sessionId && Date.now() < deadline) {
    /**
     * ONE REFUSED REQUEST ENDED THE BRING-UP FOR GOOD (D121). `refreshActions` below throws on a
     * 429, nothing caught it, and the loop died: on the farm the page sat on "Bringing up" with all
     * four steps ticked over a device that was streaming, until somebody pressed Open cockpit. A
     * tick that fails is skipped; the next one tries again.
     */
    try {
      await loadSessionDetail(sessionId);
      const sess = state.detail;
      if (sess?.transient) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      if (!sess || sess.missing) { b.error = sess?.message || 'That session is not visible.'; render(); return; }

      if (!LIVE_SESSION_STATES.has(sess.state) && sess.state !== 'QUEUED') {
        b.error = `The session ended before it was usable (${(sess.endReason || sess.state).toLowerCase()}).`;
        render();
        return;
      }

      if (sess.deviceId && LIVE_SESSION_STATES.has(sess.state)) {
        ensureLive(sess);
        // Re-read the queued actions from the shared list EVERY tick, not just when they are queued.
        // Without this the checklist held whatever the POST returned — PENDING, forever — while the
        // worker had long since finished. `state.actions` is the same list the cockpit and the Apps
        // screen read, refreshed by the ordinary poll: one source, not a private poll per screen.
        await refreshActions();
        for (const kind of ['install', 'launch']) {
          if (b[kind]?.id) b[kind] = state.actions.find((a) => a.id === b[kind].id) || b[kind];
        }

        // Queued once, on the first tick where a device exists. Queuing earlier means queuing against
        // a session with no device, which the API refuses.
        if (b.appId && !b.install) await queueBringupAction(b, 'install');
        else if (b.appId && b.install?.state === 'DONE' && b.launchAfter && !b.launch) await queueBringupAction(b, 'launch');
      }

      render();
      if (bringupDone(sess)) {
        // Straight into the cockpit. The socket opened above is not torn down on the way — the first
        // frame is already on screen by the time the cockpit renders.
        go(`#/sessions/${sessionId}`);
        return;
      }
    } catch { /* D121: a refused or failed tick; the next one tries again */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function queueBringupAction(b, kind) {
  const app = appById(b.appId);
  if (!app) return;
  try {
    const out = await api(`/v1/sessions/${encodeURIComponent(b.sessionId)}/app-actions`, {
      method: 'POST', body: { appId: app.id, kind },
    });
    b[kind] = out.action;
    if (out.warning) toast(`${KIND_LABEL[kind]} queued with a warning`, out.warning, 'warn');
  } catch (err) {
    b[kind] = { state: 'FAILED', error: err.message };
  }
  // From here the action's progress is read off the periodic /v1/app-actions refresh, which is the
  // same list the cockpit and the Apps screen read — one source, not a private poll per screen.
  await refreshActions();
  const seen = state.actions.find((a) => a.id === b[kind]?.id);
  if (seen) b[kind] = seen;
}

/**
 * `confirm` MARKS THE TWO BEATS THE WORKER ANSWERS FOR — document 04, and D16.
 *
 * "Steps 5 and 6 are different, and look different… The worker reports an outcome, never a start,
 * and its heartbeat is up to ten seconds away. There is nothing to fill, so these beats breathe —
 * the amber mark pulses on the 2.2s system loop and the note says exactly what is being waited on."
 *
 * The first four are transitions the CONTROL PLANE observes and can report as they happen; install
 * and launch are jobs handed to a machine that will answer when it answers. A spinning ring says
 * "something is turning"; nothing is turning, and on the two steps where the wait is longest that
 * was the closest thing on the screen to a progress animation with nothing behind it.
 */
function bringupStep(key, label, st, note, confirm = false) {
  return { key, label, state: st, note, confirm };
}

/**
 * The checklist, derived entirely from state the API and the socket already report.
 *
 * Nothing here is timed or faked. A step is `done` because a session row says so, an action row says
 * so, or a peer connection is carrying frames — which is why the last step can sit at `active` for
 * a while on a cold device and why that is the truth rather than a stalled animation.
 */
/**
 * WHICH BEAT THE BRING-UP IS ON — document 04's six events, resolved from CONFIRMED state only.
 *
 * Each beat is a transition between two things the farm has actually told us, never a timer. The
 * numbers are the document's own, so a reader can hold the spec beside the code:
 *
 *   0  nothing claimed      the frame is unresolved — blurred, dim, flat
 *   1  a device is ours     chassis resolves out of blur. Screen stays off
 *   2  device ready         the screen wakes: the restore glow
 *   3  attached             DEPTH LANDS. This is where the device becomes a physical object
 *   4  live view            real pixels cross-fade up, the sheen with them
 *   5  installing           the build waits outside the frame, breathing, until the worker confirms
 *   6  opened               nothing is drawn; the app arriving IS the animation
 *
 * BEAT 3 IS THE ONE THAT MOVED. Depth used to land on `data-state="live"` — the stream — so a
 * device that declares no `screen-stream` never became physical at all, and one whose negotiation
 * was slow stayed flat while it was already fully attached and driveable. The socket is what makes
 * the session real (migration 017); the video is a nicety on top of it.
 */
function bringupBeat(sess, steps) {
  // `key`, not `id` — `bringupStep(key, ...)` is the shape, and looking for the wrong field made
  // every beat resolve to 1 while looking entirely reasonable.
  const at = (key) => steps.find((x) => x.key === key);
  const done = (key) => at(key)?.state === 'done';

  if (!sess?.deviceId) return 0;
  if (done('launch')) return 6;
  if (at('install') && at('install').state !== 'pending') return 5;
  if (done('stream')) return 4;
  if (done('attach')) return 3;
  if (done('ready')) return 2;
  return 1;
}

/**
 * The persistent frame, positioned for the bring-up screen and told which beat it is on.
 *
 * Everything below is an ATTRIBUTE, not a rebuild: `data-beat` drives the CSS transitions and
 * `paintFrame` writes the geometry, so the element a person is watching is never replaced while
 * they watch it.
 */
function bringupStage(sess, device, steps) {
  const st = ensureStage();
  st.root.dataset.mode = 'bringup';
  const beat = bringupBeat(sess, steps);
  st.root.dataset.beat = String(beat);
  // `data-resolved` belongs to the COCKPIT's queued state, which is a different screen making the
  // same point. Setting both here meant two rules fighting over the same blur with different
  // opacities, and the loser was whichever the cascade happened to put second.
  delete st.root.dataset.resolved;

  // The panel interior follows the same rules it does in the cockpit — `stageState` already knows
  // about a device that declares no stream, and beat 4 is exactly its `live`.
  paintFrame(device);

  /**
   * THE BUILD'S TILE, WAITING OUTSIDE THE FRAME.
   *
   * Document 04's beat 05 travels the tile down into the screen as bytes arrive, and says plainly
   * what to do without byte progress: *"the tile waits outside the frame and lands on
   * confirmation"*. No worker reports install bytes today, so the fallback IS the design — and it
   * is honest in a way the travelling version could not be, because there is nothing to map travel
   * to. It breathes on the system loop while queued and lands when the worker confirms.
   */
  const install = steps.find((x) => x.key === 'install');
  st.tile.hidden = !install || install.state === 'pending';
  if (install) {
    st.tile.dataset.state = install.state;
    st.tile.textContent = install.label.replace(/^Installing /, '');
  }

  st.overlay.hidden = true;
  st.overlay.replaceChildren();
  return st.root;
}

function bringupSteps(sess) {
  const b = state.bringup;
  const app = b?.appId ? appById(b.appId) : null;
  const device = sess?.deviceId ? deviceById(sess.deviceId) : null;
  const canStream = !device || (device.capabilities || []).includes('screen-stream');
  const steps = [];

  const queued = sess?.state === 'QUEUED';
  steps.push(bringupStep('acquire', 'Acquiring a device from the farm',
    sess?.deviceId ? 'done' : (queued ? 'active' : 'active'),
    queued ? queueNote() : (sess?.deviceId ? (device ? deviceName(device) : short(sess.deviceId)) : null)));

  /**
   * READY WHEN THE SESSION IS ACTIVE, OR WHEN THE SOCKET THAT MAKES IT ACTIVE HAS ATTACHED (#353).
   *
   * The two are one fact seen from two places. A client attaching is what turns ALLOCATING into
   * ACTIVE (migration 017), but the worker reports the attach on its next heartbeat, so the control
   * plane learns it up to a beat after this page does. Reading only the session left this step
   * spinning under two ticked steps that depend on it, beside a phone already on screen.
   *
   * AND NOTHING IS RESTORED HERE. The subtitle used to say "Restoring the clean snapshot" on any
   * device that could. The allocator hands out only a READY device; the restore runs on RELEASE,
   * while the device reads CLEANING. An ALLOCATING session is waiting for a client to attach, so
   * that is what it says.
   */
  const attached = ATTACHED.has(state.liveState);
  const ready = sess?.state === 'ACTIVE' || (attached && LIVE_SESSION_STATES.has(sess?.state));
  steps.push(bringupStep('ready', 'Device ready',
    ready ? 'done' : (sess?.deviceId ? 'active' : 'pending'),
    !ready && sess?.state === 'ALLOCATING' ? 'Waiting for the device to confirm the connection' : null));

  /**
   * Attaching is its OWN step, separate from streaming, and the separation was earned.
   *
   * The socket is what makes a session ACTIVE (migration 017) and what carries logcat, so it matters
   * on a device that cannot stream at all. When the two were one step, a device with no
   * `screen-stream` marked it `skipped` — and a socket that was being refused outright, on a real
   * failure with a real message, was silently hidden behind that word.
   */
  const attachFailed = state.liveState === 'failed' || state.liveState === 'unrouted';
  steps.push(bringupStep('attach', 'Attaching to the device',
    attached ? 'done' : attachFailed ? 'failed' : sess?.deviceId ? 'active' : 'pending',
    attachFailed ? state.liveDetail : null));

  if (canStream) {
    const noVideo = state.liveState === 'nostream' || state.liveState === 'nodisplay';
    steps.push(bringupStep('stream', 'Connecting the live view',
      state.liveState === 'streaming' ? 'done'
        : (attachFailed || noVideo) ? 'failed'
        : sess?.deviceId ? 'active' : 'pending',
      noVideo ? state.liveDetail : null));
  } else {
    steps.push(bringupStep('stream', 'Live view', 'skipped',
      'This device does not declare screen-stream — everything else still works'));
  }

  if (b?.appId) {
    const ins = b.install;
    steps.push(bringupStep('install', `Installing ${app?.label || app?.packageName || 'the build'}`,
      ins?.state === 'DONE' ? 'done' : ins?.state === 'FAILED' ? 'failed' : ins ? 'active' : 'pending',
      ins?.state === 'FAILED' ? ins.error : ins ? 'Queued for the worker’s next heartbeat' : null,
      true));

    if (b.launchAfter) {
      const la = b.launch;
      steps.push(bringupStep('launch', `Opening ${app?.packageName || 'the app'}`,
        la?.state === 'DONE' ? 'done' : la?.state === 'FAILED' ? 'failed' : la ? 'active' : 'pending',
        la?.state === 'FAILED' ? la.error : null,
        true));
    }
  }
  return steps;
}

/**
 * What being queued actually means for the person reading it.
 *
 * "Queue 4" and "Position 4 of 6" are the same sentence in different clothes: both state a rank and
 * leave the reader to work out whether they should keep the tab open. Three things answer that, and
 * the wording below says all three — where you are, that the handover is automatic, and that this
 * page moves on by itself.
 *
 * NO ETA, and its absence is deliberate rather than an omission. Producing one needs every current
 * holder's `expiresAt`, and the sessions list does not return other tenants' lease times — so a
 * number here would be invented, which is exactly the failure every sentence in this console is
 * written to avoid. Position without an estimate still works. What would not work is neither.
 */
function queueNote() {
  const q = queuedSessions();
  const i = q.findIndex((s) => s.id === state.bringup?.sessionId);
  const place = i < 0 ? null
    : i === 0 ? 'Next in line'
      : i === 1 ? 'Second in line'
        : `Number ${i + 1} in line`;
  return place
    ? `${place}. The farm hands over the moment a lease ends — this page moves on by itself.`
    : 'Waiting for a device to free up. This page moves on by itself when one does.';
}

/**
 * "Done" is deliberately not "every step is green".
 *
 * A device that cannot stream, or a live view that failed to connect, is still a device somebody can
 * install onto and drive with WebDriver — holding them on this screen would be refusing to hand over
 * something that works. What genuinely gates the cockpit is the session being ACTIVE and any app
 * work having finished one way or the other.
 */
function bringupDone(sess) {
  if (sess?.state !== 'ACTIVE') return false;
  const b = state.bringup;
  // `settled` means "queued AND finished". An action that has not been queued yet is NOT settled —
  // treating it as settled is how the launch step got skipped entirely: the tick that saw the
  // install turn DONE also saw `b.launch` undefined, read that as nothing left to wait for, and
  // handed over the cockpit before the app was ever opened.
  const settled = (a) => Boolean(a) && (a.state === 'DONE' || a.state === 'FAILED');
  if (b?.appId && !settled(b.install)) return false;
  // Only gate on the launch where one is actually expected: a failed install means no launch is
  // ever queued, and waiting for it would strand the person on this screen.
  if (b?.appId && b.launchAfter && b.install?.state === 'DONE' && !settled(b.launch)) return false;
  // The socket has to have SETTLED either way — attached or refused with a reason. Handing over a
  // cockpit while the attach is still in flight means the person arrives to a blank stage and no
  // explanation, which is the one thing this screen exists to prevent.
  const settledSocket = ATTACHED.has(state.liveState) || state.liveState === 'failed' || state.liveState === 'unrouted';
  if (!settledSocket) return false;
  const device = sess?.deviceId ? deviceById(sess.deviceId) : null;
  const canStream = device && (device.capabilities || []).includes('screen-stream');
  // A streamable device gets a little longer: 'negotiating' means frames are seconds away, and
  // arriving mid-negotiation shows a ring in the cockpit rather than a screen.
  if (canStream && state.liveState === 'negotiating') return false;
  // `nodisplay` is settled, not pending: the negotiation finished and the answer was "no video".
  // Waiting past it strands someone on the bring-up screen holding a device that works.
  return true;
}

const STEP_TONE = { done: 'ok', active: 'accent', failed: 'bad', skipped: '', pending: '' };

function screenLaunching(id) {
  /**
   * `missing` IS NOT A SESSION. `loadSessionDetail` stores `{ id, missing: true, message }` when the
   * read 404s, and this used to accept that object as a session because it has the right `id` — so
   * the header rendered "Session d946ed62 · undefined", the `undefined` being
   * `SESSION_STATE[undefined]?.label || sess.state`. A person sent a stale bring-up link saw a
   * screen that looked half-loaded rather than one that said what had happened.
   */
  const detail = state.detail?.id === id ? state.detail : null;
  /**
   * A BRING-UP LINK TO NOTHING ENDS HERE (#364). It used to change only the subtitle and still draw
   * the stage, the five-step checklist and a Cancel button for a session that is not there, so a
   * stale or mistyped link looked like a launch in progress. The cockpit, a device, a run and an AI
   * run each end in a page that says so; this is the same, plus the way to start a real one.
   */
  if (detail?.missing) {
    return [
      pageHead([{ label: 'Farm' }, { label: 'Launch', to: '#/launch' }], 'Bringing up a device', null),
      card(null, {},
        empty(`Session ${short(id)} is not visible to this org.`,
          'It may have ended and been cleaned up, belong to another org, or the link is mistyped. '
          + 'Nothing is being brought up at this address.'),
        h('div', { class: 'row tight mt-md' }, btn('Launch a device', 'primary', () => go('#/launch')))),
    ];
  }
  const sess = detail && !detail.missing ? detail : null;
  const steps = bringupSteps(sess);
  const counted = steps.filter((s) => s.state !== 'skipped');
  const done = counted.filter((s) => s.state === 'done').length;
  const pct = counted.length ? Math.round((done / counted.length) * 100) : 0;
  const failed = steps.find((s) => s.state === 'failed');
  const device = sess?.deviceId ? deviceById(sess.deviceId) : null;

  return [
    pageHead(
      [{ label: 'Farm' }, { label: 'Launch', to: '#/launch' }],
      device ? `Bringing up ${deviceName(device)}` : 'Bringing up a device',
      sess
        ? `Session ${short(id)} \u00b7 ${(SESSION_STATE[sess.state] || {}).label || sess.state}`
        // A missing session returned above; this is the moment before the first read lands.
        : 'Asking the control plane for a device',
      h('div', { class: 'row tight' },
        btn('Cancel', 'ghost', () => cancelBringup(id)),
      ),
    ),

    state.acceptedHandover === id ? null : handoverNotice(sess),

    h('div', { class: 'bringup' },
      h('div', { class: 'bringup-stage' },
        /**
         * THE SAME FRAME THE COCKPIT WILL SHOW — document 04's continuity rule.
         *
         * This screen used to draw its own `.phone.big` div and mount the cockpit's `<video>`
         * inside it once the stream arrived, which meant a different element, a different shape and
         * a hard cut between the two screens at the exact moment the sequence was supposed to pay
         * off. `bringupStage` returns the one persistent element; appending it here MOVES it rather
         * than rebuilding it, so nothing is remounted and the decoder never restarts.
         *
         * THE PROGRESS RING IS GONE, and it is the same deletion as the cockpit's indeterminate
         * bar. `done / steps` is not a measurement of the wait: acquiring takes a second and
         * installing takes minutes, so "60%" implied a proportion the console has no basis for.
         * The frame's own state and the checklist beside it say exactly what is confirmed and what
         * is still waiting, which is everything a percentage was pretending to summarise.
         */
        bringupStage(sess, device, steps),
        h('p', { class: 'caption', text: device ? `${deviceName(device)} · Android ${device.osVersion}${geometryText(device) ? ` · ${geometryText(device)}` : ''}` : 'no device yet' }),
      ),

      h('div', { class: 'bringup-steps' },
        h('p', { class: 'micro', text: `Launching ${device ? deviceName(device) : 'a device'}` }),
        h('ul', { class: 'steplist' }, steps.map((s) => h('li', { class: `step ${s.state}${s.confirm ? ' confirm' : ''}` },
          /**
           * The outcome mark. 01 maps these three to `check`, `x` and `minus`.
           *
           * `pending` AND `waiting` DRAW NOTHING, which is the honest part. There is no glyph for
           * "we have not heard yet", and a spinner here would be a depiction of progress the
           * console cannot observe — the step's own pulse says it is waiting, and the words beside
           * it say what for.
           */
          h('span', { class: 'step-mark' },
            s.state === 'done' ? icon('check', 14)
              : s.state === 'failed' ? icon('x', 14)
                : s.state === 'skipped' ? icon('minus', 14)
                  : null,
          ),
          h('span', { class: 'stack tight' },
            h('span', { class: 'step-label', text: s.label }),
            s.note ? h('span', { class: 'caption', text: s.note }) : null,
          ),
        ))),

        failed
          ? h('div', { class: 'inset mt-md' },
              h('p', { class: 'micro bad-text', text: 'This step did not complete' }),
              h('p', { class: 'help', text: failed.note || 'The worker reported no reason.' }),
              h('p', { class: 'caption mt-sm', text: 'The device is yours either way — open the cockpit and try from there, or release it.' }),
              h('div', { class: 'row tight mt-sm' },
                btn('Open cockpit', 'primary', () => go(`#/sessions/${id}`)),
                btn('Release', 'danger', () => cancelBringup(id)),
              ),
            )
          : h('p', { class: 'caption mt-md', text: 'Every line above is a real state change reported by the control plane or the device — nothing here is on a timer.' }),

        state.bringup?.error
          ? h('p', { class: 'error-text mt-md', text: state.bringup.error })
          : null,
      ),
    ),
  ];
}


async function cancelBringup(id) {
  closeLive();
  state.bringup = null;
  try {
    await api(`/v1/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('Released', 'The device is being reset to a clean state.', 'ok');
  } catch (err) {
    toast('Could not release', err.message, 'bad');
  }
  await Promise.all([refreshDevices(), refreshSessions()]);
  go('#/launch');
}

/* ---------------------------------------------------------------------------- screen: cockpit */

/**
 * One session's detail, for the cockpit.
 *
 * Separate from `state.held` because the cockpit is URL-addressable and an ENDED session is a
 * perfectly good thing to open — it is where someone goes to read what happened.
 */
async function loadSessionDetail(id) {
  try {
    const out = await api(`/v1/sessions/${encodeURIComponent(id)}`);
    // `ice` is carried, and forgetting it was a real bug with an almost undiagnosable symptom. The
    // relay credentials live BESIDE `session` in the response, not inside it, so spreading
    // `out.session` alone silently produced a viewer with no TURN — which works perfectly on the
    // farm's own network and fails from anywhere else with an empty peer connection, no error, and
    // not a single line in the relay's log to say nobody ever called.
    state.detail = {
      ...out.session,
      dataPlane: out.dataPlane || null,
      ice: out.ice || null,
      fetchedAt: Date.now(),
    };
  } catch (err) {
    /**
     * A REFUSAL IS NOT A MISSING SESSION (D121). A 429, an outage or a dropped connection says
     * nothing about the session, and this used to record it as "not visible", which the bring-up
     * screen reads as the end. Keep what we had and let the next read try again; with nothing to
     * keep, say it could not be read, marked `transient` so nothing treats it as final.
     */
    if (transientFailure(err)) {
      if (state.detail?.id === id && !state.detail.missing) return;
      state.detail = { id, missing: true, transient: true, message: err.message };
      return;
    }
    state.detail = { id, missing: true, message: err.message };
  }
}

/** A failure worth trying again: refused for now (429), the farm failing (5xx), or no answer at all. */
export function transientFailure(err) {
  return err?.status === 429 || err?.status >= 500 || err?.status === undefined;
}

/* ------------------------------------------------------------------ the device panel */


/**
 * One icon, at a size.
 *
 * THE GEOMETRY MOVED OUT. This used to be nineteen hand-drawn path strings in this file, and the
 * sidebar and the palette used Unicode characters instead — ▶ ■ ✚ ☰ ▤ ⋮ ◎ ☍ ● ⚙ — which is most of
 * why the chrome read as unfinished: those glyphs come from whatever font the platform picked, at
 * whatever weight and baseline it felt like, so the same nav looked different on every machine and
 * matched nothing else on the screen. `icons.js` is Lucide, generated and committed, on one 24px
 * grid at one stroke weight (ADR note in `build-icon-sprite.mjs`).
 *
 * 16px in nav and rails, 14px inline with label text, 20px in empty states. The default is the nav
 * size because that is where most of the calls are.
 */
function icon(name, size = 16) {
  return iconSvg(name, size);
}

/**
 * One toolbar button. `enabled` is passed rather than inferred, because every control on this bar
 * is gated on something different — a capability, an open data channel, a live session — and a
 * button that looks available and does nothing is the thing this console refuses to ship.
 */
function toolBtn(name, label, enabled, onclick, opts = {}) {
  /**
   * THE CAPABILITY GATE LIVES HERE, not at the call site — which is the whole of `RailControl`'s
   * contract: a control "cannot be constructed in an enabled state without the capability".
   *
   * It used to live at the call sites, as `caps.includes('screenshot') ? toolBtn(…) : null`, and
   * that had two failure modes rather than one. The control DISAPPEARED, so a person on a device
   * without `screenshot` saw a rail with a gap in it and no way to learn why — the same lie by
   * omission as filtering an absent capability out of the chip list, which this console has been
   * careful never to do. And because the gate was a ternary at the call site, the next control
   * added could simply forget it.
   *
   * `requires` + `declared` are passed instead, and the answer is computed once, here.
   */
  const missing = opts.requires && !(opts.declared || []).includes(opts.requires);
  const live = Boolean(enabled) && !missing;

  /**
   * TWO KINDS OF UNAVAILABLE, and the tooltip is the only thing that separates them.
   *
   * A missing capability is a PERMANENT PROPERTY of the device — no amount of waiting produces a
   * screenshot on a device that does not declare one — while a control waiting on the stream will
   * come good in a moment. Rendering both as "dimmed" and saying nothing leaves the reader unable
   * to tell "not yet" from "not ever", which is the distinction they most need.
   */
  const why = missing
    ? `${label} — this device does not declare ${opts.requires}. That is a property of the device, not a fault.`
    : enabled
      ? label + (opts.kbd ? ` (${opts.kbd})` : '')
      : `${label} — not available until the live view is connected.`;

  return h('button', {
    class: `devbtn${opts.active ? ' on' : ''}${missing ? ' undeclared' : ''}`,
    title: why,
    disabled: !live,
    onclick,
  },
    icon(name, 20),
    // The rail is icons, and an icon is not a name. This span is the only thing a screen reader
    // has to read, so it carries the REASON as well as the label when there is one.
    h('span', { class: 'sr', text: why }),
  );
}

/**
 * The device panel, kept ALIVE across renders.
 *
 * This is the one part of the console that is not rebuilt on every poll, and the reason is
 * measurable rather than stylistic: `render()` replaces the whole page every five seconds, and a
 * `<video>` element that is destroyed and recreated drops its stream, re-attaches `srcObject` and
 * re-decodes — a visible stutter twice a minute on the one surface where smoothness is the product.
 *
 * So the root node, the frame and the video are created once and cached on `state.stage`. Renders
 * re-append the same node and repaint only the parts that actually changed: the toolbar's disabled
 * states, the overlay, and the caption. Moving a live `<video>` between parents keeps its stream.
 */
/**
 * THE ONE CONTINUITY RULE — document 04.
 *
 * *"The stage element is never unmounted between bring-up and session. If it reloads, the illusion
 * that you watched THIS device arrive is gone, and with it most of the value of the sequence."*
 *
 * So the frame is built ONCE, here, and both screens append the same element. Appending a node that
 * already has a parent MOVES it — it is not recreated — so the device a person watched resolve out
 * of blur on the bring-up screen is the identical DOM element, with the identical `<video>` and its
 * identical decoder state, that they then drive in the cockpit.
 *
 * This used to be inlined in `stagePanel`, and the bring-up screen drew its own `.phone.big` div
 * instead: a different element, a different shape, and a hard cut between the two screens at the
 * exact moment the sequence was supposed to pay off.
 */
function ensureStage() {
  if (!state.stage) {
    /**
     * The video IS the frame's panel — it is passed into `buildFrame` rather than created by it.
     *
     * That is the continuity requirement, and it is the reason this element is created once here
     * and never again: a `<video>` that is destroyed and recreated drops its stream, re-attaches
     * `srcObject` and re-decodes. `render()` replaces the whole page every five seconds, so a
     * rebuilt panel is a visible stutter twice a minute on the one surface where smoothness is the
     * product. It also has to survive the transition from bring-up into the session, which is why
     * `DeviceStage` must not unmount between the two.
     *
     * It keeps `dev-video` alongside `mf-panel`: `live.js` finds the tap layer through this
     * element's parent, and the keyboard-routing checks match on that class.
     */
    const video = h('video', {
      id: 'device-video', class: 'dev-video mf-panel',
      autoplay: true, playsinline: true, tabindex: '0',
    });

    const dom = buildFrame(video);
    const overlay = h('div', { class: 'dev-overlay' });
    // Local echo of your own taps. `pointer-events: none`, so it can never intercept a gesture.
    // Inside the glass beside the video, because `live.js` reaches it as `video.parentElement`.
    const taps = h('div', { class: 'dev-taps' });
    dom.glass.append(overlay, taps);

    const toolbar = h('div', { class: 'devbar' });

    /**
     * The keyboard hint lives BELOW the phone, never on it.
     *
     * It was briefly drawn inside the bezel, and that was wrong twice over: it covered Android's
     * own navigation bar, and it sat exactly in the swipe-up gesture zone — so the one affordance
     * added to explain input was standing on top of the input. The punch-hole is the single
     * exception to that rule and is narrow on purpose; this hint is not in its category.
     *
     * A sibling of the caption rather than a child, because the caption is written with
     * `textContent` on every paint and would wipe it out.
     */
    const caption = h('p', { class: 'caption dev-caption-text' });
    const kbd = h('span', { class: 'dev-kbd', text: 'keyboard → device' });
    const captionRow = h('div', { class: 'dev-caption' }, caption, kbd);

    /**
     * The build's tile — beat 05. Created once with the frame rather than per render, for the same
     * reason as everything else in here: this element sits beside a `<video>` that must never be
     * rebuilt, and a node created on a five-second poll is a node destroyed on a five-second poll.
     */
    /**
     * D15 — IT IS A CHILD OF THE FRAME'S WRAPPER, and that is what makes "outside the frame" true.
     *
     * It used to be a sibling of `.dev-fit`, positioned `top: 6px` against the STAGE. The stage is
     * a flexible box and the frame is centred in it, so how far the frame's top edge sat below the
     * stage's depended on the viewport: roomy on a short screen, and on a tall one only about
     * twenty pixels — at which point a tile six pixels down overlapped the bezel it was supposed to
     * be waiting above. Seen on the lab, where it read as half-attached to the device.
     *
     * Anchored to `.dev-fit` — whose box IS the frame's box — `bottom: 100%` means "above the
     * frame" in every viewport, and the landing travel is measured from the same edge. Document 04
     * beat 05 is unambiguous that the two positions are outside and inside: "the tile waits outside
     * the frame — it does not enter until the worker confirms".
     */
    const tile = h('div', { class: 'dev-tile', hidden: true });
    const screenWrap = h('div', { class: 'dev-fit' }, dom.root, tile);

    const root = h('div', { class: 'devpanel' },
      toolbar,
      h('div', { class: 'dev-stage' }, screenWrap),
    );
    state.stage = {
      root, video, overlay, toolbar, caption, tile, zoom: 1,
      dom,
      // `frame` is the glass box: the inspector places its overlay against it, and it is the
      // element whose bounds are the device's own panel.
      frame: dom.glass,
      // Per-viewer, and remembered: someone comparing a screenshot against the device wants the
      // chrome gone, and wants it to stay gone on the next device they open. Wrapped because a
      // browser with site data blocked THROWS on read rather than returning null, and the panel
      // must still render for that viewer.
      chrome: readChromePref(),
      sheen: readSheenPref(),
    };
    root.appendChild(captionRow);
  }
  return state.stage;
}

function stagePanel(sess, live) {
  const device = deviceById(sess.deviceId);
  const caps = device?.capabilities || [];
  ensureStage();

  const st = state.stage;
  /**
   * A THIRD MODE, AND IT IS NOT COSMETIC — document 04 S4, and D10/D11.
   *
   * `session` and `bringup` were the only two, so a finished session was drawn exactly like a
   * running one: a full-height stage under a rail of controls, with the accounting — held for,
   * actions, artifacts, reset — pushed below the fold underneath a full-screen dead phone. The
   * design puts those numbers BESIDE the frame, and it says why: "the frame stays, dimmed and dark,
   * at flat elevation… keeping it is what makes the ended session read as a device you gave back
   * instead of a page that expired."
   *
   * QUEUED IS NOT ENDED. It has its own unresolved-frame treatment through `data-resolved`, and
   * conflating the two is the mistake `paintOverlay` above already had to be corrected for — a
   * person waiting in line was told their session had ended. The condition is the same one
   * `endedSummary` uses, deliberately, so the two cannot disagree about which sessions are over.
   */
  const ended = !live && sess.state !== 'QUEUED';
  st.root.dataset.mode = ended ? 'ended' : 'session';
  /**
   * THE BEAT DOES NOT FOLLOW THE ELEMENT INTO THE COCKPIT.
   *
   * This is the cost of the continuity rule: the frame is deliberately never unmounted, so every
   * attribute the bring-up screen put on it is still there when the cockpit takes it over. A
   * leftover `data-beat="2"` would hold the chassis flat and the contact ellipse at zero on a
   * session that is fully attached — the device would arrive in the cockpit looking like it had not
   * finished arriving.
   */
  delete st.root.dataset.beat;
  /**
   * AND NEITHER DOES THE TILE FOLLOW THE ELEMENT IN, for the same reason as the beat above it.
   *
   * `bringupStage` unhides the build's tile and nothing hid it again, so the element the cockpit
   * takes over could arrive still carrying the label from beat 05. Document 04's beat 06 settles
   * "the whole composition into the session layout", and a tile pinned above the frame is not part
   * of that layout — the installed build is already named by the chip in the header.
   */
  st.tile.hidden = true;
  paintToolbar(sess, live, caps);
  paintOverlay(sess, live, caps);
  paintFrame(device);

  st.caption.textContent = device
    ? `${deviceName(device)}${screenOf(device)} · Android ${device.osVersion} · ${sess.region || 'lab'}`
    : 'no device';
  return st.root;
}

/**
 * Shape, chrome and state, written as CSS custom properties so resizing costs no layout thrash.
 *
 * GEOMETRY COMES FROM THE DEVICE and the frame comes from the profile, and the two are never mixed.
 * The live socket's `screen` wins over the registered one because it is the panel the stream is
 * actually being encoded from; the registered one is what a card has before a session exists. If
 * the two ever disagree the DEVICE is right — drawing a shape the device is not is the one thing a
 * device-mirroring panel must never do.
 *
 * `frameFor` returns ONE SHAPE for all four cases, so there is no per-device branch left in here.
 * Adding a profile row gives a new device a correct frame with no change to this function at all —
 * which is the entire reason the resolver exists.
 */
function paintFrame(device) {
  const st = state.stage;
  applyFrame(st.dom, frameFor(device, state.live?.screen), {
    state: stageState(device),
    zoom: st.zoom,
    // Chrome off flattens the frame to a bare panel: one attribute, no re-layout of the video.
    sheen: st.chrome ? st.sheen : 0,
  });

  st.dom.root.dataset.chrome = st.chrome ? 'on' : 'off';
  st.root.dataset.chrome = st.chrome ? 'on' : 'off';
  st.root.dataset.hasChrome = hasChrome(device) ? 'yes' : 'no';
}

/**
 * Which of the four panel states this device is in.
 *
 * DEPTH IS A STATE VARIABLE, so this is not cosmetic: the shadow is shallow until the data plane
 * attaches and lands when it does, which is what makes the device visibly become physical at the
 * moment it becomes real. Get this wrong and the frame is merely a picture of a phone.
 *
 * IT READS `state.liveState`, NOT `state.live`. The first version tested for the LiveSession
 * OBJECT, which exists from the moment a socket is opened and says nothing about whether anything
 * is on the screen — so a cockpit mid-negotiation reported `off`, the shadow never landed, and the
 * whole mechanic silently did nothing while looking implemented. `liveState` is the actual state
 * machine and it is what the overlay beside this already reads.
 *
 * `nosignal` is decided by the DEVICE'S DECLARATION, never by a failure to connect. A device
 * without `screen-stream` is not broken and must not be drawn as though it were — input, logcat,
 * install and WebDriver all still work on it, and the panel says so in words. A negotiation that
 * FAILED is a different thing again, and it falls back to `off`: the overlay explains it, and
 * dressing a transient failure as a permanent property of the device would be the same lie in the
 * other direction.
 */
function stageState(device) {
  if (device && !(device.capabilities || []).includes('screen-stream')) return 'nosignal';
  if (state.liveState === 'streaming') return 'live';
  // The device declared a stream and the negotiation settled on there being no video after all.
  if (state.liveState === 'nostream' || state.liveState === 'nodisplay') return 'nosignal';
  // Opening the socket, authenticating, negotiating: alive, and nothing to show yet. The only
  // state in the system with a pulse, because it is the only one with no observable interior.
  if (state.liveState && state.liveState !== 'idle' && state.liveState !== 'failed'
      && state.liveState !== 'unrouted') return 'waking';
  return 'off';
}

/** Chrome preference, defaulting to shown, and never throwing on a browser that blocks site data. */
function readChromePref() {
  try {
    return localStorage.getItem('mfarm.chrome') !== 'off';
  } catch {
    return true;
  }
}

/**
 * The glass sheen, as a NUMBER the viewer can take to zero.
 *
 * It tints real pixels by 7% at the top edge, which is most of what makes the frame read as glass
 * rather than as a hole cut in a card — and which is unacceptable to anyone doing visual-comparison
 * work, where any tint over the framebuffer invalidates the comparison. A value rather than a
 * boolean so it is one property write and no branch.
 */
function readSheenPref() {
  try {
    const raw = localStorage.getItem('mfarm.sheen');
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.07;
  } catch {
    return 0.07;
  }
}

function setChromePref(on) {
  const st = state.stage;
  if (!st) return;
  st.chrome = on;
  try {
    localStorage.setItem('mfarm.chrome', on ? 'on' : 'off');
  } catch {
    // A viewer with site data blocked keeps the setting for this panel only. Losing a preference is
    // not worth failing the click over.
  }
  const device = deviceById(state.detail?.deviceId);
  paintFrame(device);
  paintToolbar(state.detail, true, device?.capabilities || []);
}

function setZoom(z) {
  const st = state.stage;
  if (!st) return;
  st.zoom = Math.min(2.5, Math.max(0.4, Number(z.toFixed(2))));
  // One property on the frame root; the six elements derive from it. No re-render, and no transform
  // on the video — which would pull the decoded frame onto the chassis's compositor layer.
  st.dom.root.style.setProperty('--f-zoom', String(st.zoom));
  paintToolbar(state.detail, true, deviceById(state.detail?.deviceId)?.capabilities || []);
}

/**
 * The control bar, in Android's own order: system buttons together, hardware keys above them.
 *
 * Every entry is present only where it can work. `power`, `back`, `home` and `overview` ride the
 * WebRTC `device-control` channel, so they need an open peer connection; volume and rotate go
 * through the data plane because Cuttlefish exposes no control-channel command for them; screenshot
 * needs the capability. Nothing here is rendered disabled-with-a-tooltip as a stand-in for a
 * feature that does not exist.
 */
function paintToolbar(sess, live, caps) {
  const st = state.stage;
  if (!st) return;
  /**
   * D11 — GONE, NOT DISABLED, and the distinction is the whole point.
   *
   * Every control below is drawn "visible and inert" when the device cannot honour it, and that is
   * right for a CAPABILITY gap: a struck-through Screenshot answers "why can I not screenshot
   * this?" with something the reader can see. It is wrong here. None of these will ever work again
   * for this session, whatever the device can do — the session is over — so a rail of eleven dimmed
   * buttons offers a menu of things that cannot happen and invites somebody to hunt for the reason
   * they are greyed out. Document 04 S4 is explicit: "the live view and controls are gone".
   *
   * Emptied rather than left stale, because the toolbar is a persistent element like everything
   * else on this stage: a rail painted for the last live session would otherwise survive into the
   * ended one.
   */
  if (!live && sess?.state !== 'QUEUED') { st.toolbar.replaceChildren(); return; }
  const streaming = state.liveState === 'streaming';
  const attached = ATTACHED.has(state.liveState);
  /**
   * Power/Back/Home/Overview need a device to send to, NOT a picture of it.
   *
   * This used to be `streaming && control.readyState === 'open'`, which tied four buttons to the
   * WebRTC datachannel — and a physical handset never negotiates one. The result was a phone whose
   * Volume and Rotate worked, beside a Home button that did nothing, because those two groups were
   * written against different transports and only one of them was gated on video.
   *
   * `pressButton` now falls back to the data-plane socket, so the honest gate is the same one
   * Volume and Rotate use: is this session attached to a device.
   */
  const ctrl = attached;

  // On a device with no video the screen is a picture, so every button that changes the screen
  // has to ask for a new one (M4).
  const still = stillMode(caps);
  const press = (cmd) => () => {
    if (!state.live?.pressButton(cmd)) toast('Not connected', 'The device control channel is not open yet.', 'warn');
    else if (still) stillSoon();
  };
  const send = (msg) => () => { if (state.live?.sendControl(msg) && still) stillSoon(); };

  /**
   * `.filter(Boolean)` because the last entry is CONDITIONAL, and `replaceChildren` is not `add()`.
   *
   * `add()` skips null; the DOM does not — `replaceChildren(null)` appends the literal text "null".
   * The chrome toggle at the end of this list is `… : null` on an unprofiled device, so every
   * session on `cf-1`, `cf-2` or a physical handset drew the word `null` under the toolbar. Seen on
   * a real session 2026-08-31.
   *
   * Same shape as the crash in issue 37: a helper that handles the edge case, bypassed at one call
   * site. `paintOverlay` already carries this exact filter, which means somebody hit it once and
   * fixed only the site in front of them.
   */
  st.toolbar.replaceChildren(...[
    toolBtn('power', 'Power', ctrl, press('power')),
    toolBtn('volup', 'Volume up', attached, send({ t: 'key', name: 'volume_up' })),
    toolBtn('voldown', 'Volume down', attached, send({ t: 'key', name: 'volume_down' })),
    h('span', { class: 'devbar-sep' }),
    toolBtn('rotl', 'Rotate left', attached, send({ t: 'rotate', dir: 'left' })),
    toolBtn('rotr', 'Rotate right', attached, send({ t: 'rotate', dir: 'right' })),
    h('span', { class: 'devbar-sep' }),
    toolBtn('back', 'Back', ctrl, press('back')),
    toolBtn('home', 'Home', ctrl, press('home')),
    toolBtn('overview', 'Overview', ctrl, press('menu')),
    h('span', { class: 'devbar-sep' }),
    /**
     * VISIBLE AND INERT, never removed. A control the device cannot honour is drawn dashed and
     * dimmed with a tooltip naming the capability, so the absence is explained by something you can
     * SEE — document 04's rule, and the same reasoning that keeps an undeclared capability in the
     * chip list rather than filtering it out.
     */
    toolBtn('camera', 'Screenshot', Boolean(live), () => void takeScreenshot(),
      { requires: 'screenshot', declared: caps }),
    // Inspecting needs a screen to pick from — the video, or on a device without one, its picture.
    toolBtn('inspect', state.inspect.on ? 'Stop inspecting' : 'Inspect elements',
      streaming || (still && attached), () => setDockTab(state.inspect.on ? 'logs' : 'inspector'),
      { active: state.inspect.on, requires: 'ui-hierarchy', declared: caps }),
    toolBtn('refresh', 'Reconnect', Boolean(live), () => reconnectLive()),
    h('span', { class: 'devbar-sep' }),
    /**
     * ZOOM AND FIT NEED THE STREAM, so they are gated on the CAPABILITY as well as the transport.
     *
     * Document 04 S2 names them alongside screenshot — "screenshot, zoom and fullscreen are struck
     * through in the rail because they need the stream" — and gating them on `streaming` alone gets
     * the wrong half of that. On a device that declares no `screen-stream` these can never work, and
     * a transport gate says "not available until the live view is connected": "not yet" for
     * something that is "not ever".
     *
     * That inaccuracy was INTRODUCED by the commit before this one. The buttons were dimmed with a
     * bare "Zoom in" title, which claimed nothing; adding a reason made them claim something false
     * on the one device where it matters. A better tooltip is worse than none if it is wrong.
     */
    toolBtn('zoomin', 'Zoom in', streaming, () => setZoom(st.zoom + 0.15),
      { requires: 'screen-stream', declared: caps }),
    toolBtn('zoomout', 'Zoom out', streaming, () => setZoom(st.zoom - 0.15),
      { requires: 'screen-stream', declared: caps }),
    toolBtn('fit', 'Fit to panel', streaming, () => setZoom(1),
      { requires: 'screen-stream', declared: caps }),
    /**
     * Hide the phone body — and with it the punch-hole, which is the only thing this console draws
     * over the device screen.
     *
     * OFFERED ONLY ON A DEVICE THAT HAS CHROME, and this is NOT the rule two controls above being
     * broken. The screenshot and inspector controls stay visible because a missing capability is a
     * fact about the device the reader needs told — "why can I not screenshot this?" is a question
     * somebody will otherwise ask the wrong person. There is no equivalent question here: an
     * unprofiled device has no body to hide, so the control's absence explains nothing because
     * there is nothing to explain. A struck-through "hide the body it does not have" would be
     * noise dressed as honesty.
     *
     * It is not gated on the stream: the body is drawn whether or not video has negotiated, so
     * hiding it has to work in exactly the state where someone is squinting at a black rectangle
     * wondering what is covering it.
     */
    hasChrome(deviceById(sess?.deviceId))
      ? toolBtn('phone', st.chrome ? 'Hide device body' : 'Show device body',
          true, () => setChromePref(!st.chrome), { active: st.chrome })
      : null,
  ].filter(Boolean));
}

/**
 * Whatever is covering the screen right now — a progress ring, a reason, or nothing.
 *
 * Separate from the video so that reaching `streaming` is one class change rather than a rebuild.
 */
function paintOverlay(sess, live, caps) {
  const st = state.stage;
  const canStream = caps.includes('screen-stream');
  const show = (...kids) => { st.overlay.replaceChildren(...kids.filter(Boolean)); st.overlay.hidden = false; st.root.dataset.live = 'off'; };

  if (state.liveState === 'streaming') {
    st.overlay.replaceChildren();
    st.overlay.hidden = true;
    st.root.dataset.live = 'on';
    return;
  }

  /**
   * A SESSION THAT ENDED SAYS WHO ENDED IT, WHEN, AND HOW LONG IT RAN.
   *
   * "Session ended" is the state, and the state is the least useful thing to tell somebody who is
   * looking at a screen that has stopped: they can see it stopped. What they cannot see is whether
   * they released it or the farm expired it, how much of their lease they used, and whether the
   * device came back clean. Every one of those is a fact the API already returns.
   *
   * The end reason is rendered from `endReason` rather than assumed — a lease that expired and a
   * device somebody released are different stories, and reading "released by you" about an expiry
   * would be a small lie in the one place a person is trying to work out what happened.
   */
  /**
   * WAITING IS NOT ENDING, and this branch used to call them the same thing.
   *
   * `live` is false for a QUEUED session — it has no device yet — so a queued session opened at
   * `#/sessions/<id>` was told "Session ended" about a session that has not started. The frame is
   * present but UNRESOLVED here, per document 04's queued state: it has not been allocated, so it
   * is not yet a real object and nothing about it firms up until a device is claimed.
   */
  if (!live && sess.state === 'QUEUED') {
    /**
     * THE COPY GOES OUTSIDE THE BLUR, and finding out why cost a screenshot.
     *
     * `filter: blur()` applies to every descendant, and the overlay lives inside the frame's glass
     * — so the first version of this put the sentence explaining the unresolved frame INSIDE the
     * unresolved frame, and rendered nine pixels of blur over its own explanation. The design
     * agrees and always did: its queued state draws the copy as a block BESIDE the frame, not on
     * it, because there is nothing on the panel to annotate yet.
     */
    st.root.dataset.resolved = 'no';
    st.overlay.replaceChildren();
    st.overlay.hidden = true;
    return;
  }
  st.root.dataset.resolved = 'yes';

  /**
   * THE SENTENCE MOVED OUT OF THE GLASS — D10's other half.
   *
   * It used to be rendered here, over the panel, and that was survivable while the ended stage was
   * full height. It is not now: the frame settles to about a third of that, and a paragraph
   * explaining who released the session and how long it ran does not belong inside a 300px-wide
   * phone whatever the height. Document 04 S4 draws it BESIDE the frame, with the numbers, and
   * `endedSummary` renders it there.
   *
   * The panel keeps the two words that label what you are looking at, which is all a dark screen
   * needs — the frame is a memento at this point, not a surface carrying an explanation.
   */
  if (!live) {
    return show(h('p', { class: 'micro', text: 'Session ended' }));
  }
  /**
   * NO LIVE VIEW IS A PROPERTY OF THE DEVICE, NOT A FAULT.
   *
   * This panel is otherwise identical to the ones above it that report a failure, so the words are
   * the only thing that separates "this cannot happen here" from "this went wrong". Naming what
   * DOES still work is the half that stops somebody abandoning a device that would have served
   * them perfectly well.
   */
  st.overlay.classList.remove('is-still');
  /**
   * A DEVICE WITHOUT VIDEO IS STILL OPERATED — M4.
   *
   * This panel used to end the story at "No live view", and on a handset that is every session:
   * the Inspector read the whole screen and then told you to "tap anything on the device" with
   * nothing to tap. Now the screen is its latest picture, refreshed after everything you do, with
   * the element tree drawn over it — and taps, drags and typing go to the device by coordinate over
   * the data plane, which carried those verbs all along.
   */
  if (!canStream && stillMode(caps) && ATTACHED.has(state.liveState)) {
    show(paintStill(deviceById(sess.deviceId), caps));
    st.overlay.classList.add('is-still');
    return;
  }
  if (!canStream) {
    return show(
      // Amber, not grey: document 04 marks this state. It is not a fault, but it IS the reason the
      // panel is empty, and a grey line reads as a caption rather than as the answer.
      h('p', { class: 'micro warn-text', text: 'No live view' }),
      /**
       * `screen-stream` IS STRUCK WHERE IT IS NAMED, exactly as the capability chips on device
       * detail are struck and for the same reason: the strike is what makes "declares no" a thing
       * you can see rather than a sentence you have to parse. Three surfaces now use one visual for
       * one fact — the chip, the rail control, and this.
       */
      h('p', { class: 'help' },
        'This device declares no ',
        h('s', { class: 'mono', text: 'screen-stream' }),
        '. That is a property of the device, not a fault.'),
      /**
       * NAMED IN FULL, because the half-list was doing the opposite of its job. It read "Input,
       * logcat, install and WebDriver still work" and left out keyboard and launch — so a person
       * deciding whether this device was worth keeping read a shorter list of capabilities than the
       * device actually has. Document 04 S2 heads this "Everything else works" for that reason: the
       * point is not that some things work, it is that only the three needing pixels do not.
       */
      // A panel, not two more lines of the same paragraph — document 04 gives this its own box,
      // because it is the half that decides whether the device is worth keeping.
      h('div', { class: 'worksbox' },
        h('p', { class: 'worksbox-h', text: 'Everything else works' }),
        h('p', { class: 'caption', text: 'Input, keyboard, install, launch, logcat and WebDriver are all live. Screenshot, zoom and fullscreen are struck through in the rail because they need the stream.' })),
    );
  }

  switch (state.liveState) {
    case 'nodisplay':
      return show(
        h('p', { class: 'micro warn-text', text: 'Connected, but no display' }),
        h('p', { class: 'help', text: state.liveDetail || 'The device is not publishing a display.' }),
        caps.includes('screenshot')
          ? h('div', { class: 'row tight mt-sm' }, btn('Take a screenshot', 'primary', () => takeScreenshot()))
          : null,
      );
    case 'nostream':
      return show(
        h('p', { class: 'micro', text: 'No live view' }),
        h('p', { class: 'help', text: state.liveDetail || 'This device declares no screen-stream. That is a property of the device, not a fault.' }),
        h('p', { class: 'caption', text: 'Input, logcat, install and WebDriver still work.' }),
      );
    case 'failed':
    case 'unrouted':
      return show(
        h('p', { class: 'micro bad-text', text: 'The live view did not connect' }),
        h('p', { class: 'help', text: state.liveDetail || 'No reason was reported.' }),
        h('div', { class: 'row tight mt-sm' }, btn('Try again', 'primary', () => reconnectLive())),
      );
    /**
     * IDLE IS NOT PROGRESS, and this branch used to draw it as 80% of some.
     *
     * `ensureLive` returns without starting anything when the session carries no browser route to
     * the data plane, leaving `liveState` at its initial `idle` — and this switch's default arm
     * caught that alongside the three real negotiation states, so the panel showed a ring at 80%
     * and "Negotiating the media connection" for a connection that had not been attempted and
     * never would be. A bar that fills for something nobody is doing is precisely the motion this
     * console refuses to ship, and it contradicted the panel beside it, which was already saying
     * there were no data-plane coordinates.
     *
     * Named explicitly rather than left to the default, so the next state added to the machine
     * fails loudly here instead of being quietly reported as 80% done.
     */
    case 'idle':
      return show(
        h('p', { class: 'micro', text: 'No live view yet' }),
        h('p', { class: 'help', text: 'This session has no route to the data plane, so nothing is being negotiated. The device itself is held and WebDriver still works.' }),
      );

    /**
     * THE HANDSHAKE, AS TEXT — and the third invented percentage removed.
     *
     * This drew `progressRing(25 | 55 | 80)`: three hardcoded numbers standing in for socket
     * stages that have no extent to be a fraction of. Nothing measures how far through a WebRTC
     * negotiation you are — a candidate pair either forms or it does not — so "80%" was a picture
     * of a quantity that does not exist, and it sat on the one surface whose entire value is that
     * it does not do that.
     *
     * Document 04 beat 04 says how these belong: *"Sub-states (ICE, codec) read as a line of
     * machine text under the step, not as motion."* A breathing mark says the page is alive and the
     * words say what it is waiting for, which is the whole of what is known.
     */
    case 'connecting':
    case 'authenticated':
    case 'negotiating':
      return show(
        h('p', { class: 'row tight' },
          h('span', { class: 'dot warn breathe' }),
          h('span', { class: 'micro', text: 'Connecting the live view' })),
        h('p', { class: 'caption', text:
          state.liveState === 'connecting' ? 'Opening the data plane'
            : state.liveState === 'authenticated' ? 'Asking the device to stream'
            : 'Negotiating the media connection' }),
        h('p', { class: 'mono meta', text: `state: ${state.liveState}` }),
      );

    /**
     * An unrecognised state. It cannot be drawn as progress, because the one thing known about it
     * is that this file does not know what it means.
     */
    default:
      return show(
        h('p', { class: 'micro', text: 'Connecting' }),
        h('p', { class: 'help', text: state.liveDetail || `The live view reported "${state.liveState}", which this console does not have words for yet.` }),
      );
  }
}

/**
 * What happened to this session, in one sentence, from what the API actually reported.
 *
 * Three facts, and each is dropped rather than guessed when it is missing: who ended it, when, and
 * how long it ran. The device's fate is stated only for a virtual device, because it is only true
 * of one — a physical handset has no snapshot to be restored from, and telling somebody their
 * borrowed phone was "reset from its clean snapshot" would be inventing a reset that never
 * happened on the one kind of device where that matters most.
 */
function endedSentence(sess) {
  const device = deviceById(sess?.deviceId);
  /**
   * KEYED ON THE REASONS THE CONTROL PLANE ACTUALLY WRITES, not on a plausible set.
   *
   * Every string below is a literal passed to `release()` in `allocator.ts`, `sessions.ts` and
   * `webdriver.ts`, or set directly by a migration's sweep. A key that is merely likely — `expired`
   * rather than `timeout` — silently falls through to the generic word, and the panel then explains
   * nothing while looking as though it did.
   *
   * The unmapped case says "Ended" rather than printing the raw reason: a reader who meets
   * `session_not_created` learns nothing from it, and it is on the session's details table anyway,
   * as machine text, where it belongs.
   */
  const cause = {
    client_request: 'Released by you',
    webdriver_quit: 'Ended when your driver quit',
    timeout: 'The lease ran out',
    idle_timeout: 'Reclaimed by the farm after going idle',
    device_quarantined: 'Ended because the device was taken out of service',
    client_disconnect: 'Ended when the connection dropped',
    no_capacity: 'Ended before it started — no device was free',
    no_endpoint: 'Ended before it started — the device had no automation endpoint',
    session_not_created: 'Ended before it started — the device refused the session',
  }[sess?.endReason] || 'Ended';

  const at = sess?.endedAt ? new Date(sess.endedAt) : null;
  const clockAt = at && !Number.isNaN(at.getTime())
    ? ` at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : '';
  const ran = sess?.startedAt && sess?.endedAt ? `, after ${lengthInWords(sess.startedAt, sess.endedAt)}` : '';

  /**
   * WHAT IS TRUE OF THE DEVICE NOW, not what will be true once it has reset (#341).
   *
   * This used to say "was reset … and is back in the pool" the instant Release was pressed, while
   * the header beside it still said 1 of 2 ready and the reset had thirty seconds to run. The device
   * row is on the five-second poll, so the sentence moves on by itself when the reset finishes.
   * A device that is busy again — somebody else's session — did come back, so it keeps the old words.
   */
  const real = !device || isRealDevice(device);
  const heldByAnother = (state.sessions || []).some((s) => s.id !== sess?.id
    && s.deviceId === sess?.deviceId && LIVE_SESSION_STATES.has(s.state));
  const endedAt = sess?.endedAt ? Date.parse(sess.endedAt) : NaN;
  const justEnded = Number.isFinite(endedAt) && Date.now() - endedAt < EVIDENCE_SETTLE_MS;
  const resetting = device && !heldByAnother && (['CLEANING', 'BOOTING', 'PREPARING'].includes(device.state)
    // The device row lags the release by up to one poll and still reads busy. The device list
    // carries no holder id, so "busy, just after this ended, and not one of ours" is the test.
    || (justEnded && ['RESERVED', 'SESSION_ACTIVE'].includes(device.state)));
  const out = device && ['QUARANTINED', 'OFFLINE'].includes(device.state);
  const fate = out ? 'The device is out of the pool right now.'
    : resetting ? (real ? 'The device is being made ready for the next person.' : 'The device is being reset to a clean state.')
      : real ? 'The device is back in the pool.'
        : 'The device was reset to a clean state and is back in the pool.';

  return `${cause}${clockAt}${ran}. ${fate}`;
}

/** ` · 720 × 1280`, or nothing at all when neither side has reported a panel size. */
function screenOf(device) {
  const s = state.live?.screen || device?.screen;
  return s?.width ? ` · ${s.width} × ${s.height}` : '';
}

function reconnectLive() {
  closeLive();
  render();
  loadSessionDetail(state.route.id).then(() => { ensureLive(state.detail); render(); });
}

async function takeScreenshot() {
  if (!state.live) { toast('Not connected', 'Open the live view first.', 'warn'); return; }
  try {
    await state.live.screenshot();
    toast('Screenshot taken', 'It is kept with this session’s evidence, in the panel on the right.', 'ok');
  } catch (err) {
    toast('Screenshot failed', err.message, 'bad');
  }
}

/* ------------------------------------------------------------------ logcat dock */

/** Which levels each filter admits. Choosing E shows only errors and fatals, not "E and above". */
const LEVEL_SET = { E: ['E', 'F'], W: ['W'], I: ['I'], D: ['D', 'V'] };

/** The four chips, in the order they are drawn. */
const LEVEL_CHIPS = [['E', 'Error'], ['W', 'Warn'], ['I', 'Info'], ['D', 'Debug']];
/** Which chip a line answers to — the inverse of `LEVEL_SET`, so fatal reads as an error. */
const LEVEL_OF = Object.fromEntries(Object.entries(LEVEL_SET).flatMap(([chip, lv]) => lv.map((l) => [l, chip])));

/**
 * A LINE WHOSE LEVEL DID NOT PARSE IS ALWAYS SHOWN. It is not a debug line, it is a line nobody
 * could classify — and a filter that hides what it cannot read hides the stack trace continuation
 * that follows every crash.
 */
function levelShown(levels, level) {
  const chip = LEVEL_OF[level];
  return !chip || !levels || levels[chip] !== false;
}

/**
 * Lines per chip, AFTER the scope and the text filter and BEFORE the chips themselves — so each
 * chip says what turning it on would add, whether or not it is on.
 */
export function levelCounts() {
  const n = { E: 0, W: 0, I: 0, D: 0 };
  for (const l of visibleLog({ ignoreLevels: true })) {
    const chip = LEVEL_OF[l.level];
    if (chip) n[chip] += 1;
  }
  return n;
}

/**
 * The package whose lines the 'app' scope keeps, or null when nothing is installed.
 *
 * Read from the session's own confirmed actions rather than held separately, so it cannot disagree
 * with what the Tools panel says is on the device.
 */
function scopedPackage() {
  const id = state.route.name === 'cockpit' ? state.route.id : state.held?.id;
  return id ? (installedOn(id)?.packageName ?? null) : null;
}

/**
 * Exported for the same reason `state` is: the log pane paints itself into a node rather than
 * through `render()`, so a screen-level test cannot see which lines survived. This IS the decision
 * worth testing — a filter that quietly hides an error is worse than no filter — and it is a pure
 * function of `state.log`, which makes it the right seam.
 */
export function visibleLog({ ignoreLevels = false } = {}) {
  const { lines, filter, levels, scope } = state.log;
  const needle = filter.trim().toLowerCase();
  const pkg = scope === 'app' ? scopedPackage()?.toLowerCase() : null;

  return lines.filter((l) => {
    if (!ignoreLevels && !levelShown(levels, l.level)) return false;
    /**
     * SCOPE IS A NAME MATCH, AND IT IS NOT A PERFECT APP FILTER — which is why the control says
     * "This app" and the help text says what it really does.
     *
     * Android's log carries no package on a line; it carries a pid and a tag. Resolving the pid
     * would mean the worker reporting it and the protocol carrying it, and a pid changes every time
     * the app restarts. Matching the package name catches the framework's own lines about the app
     * (`ActivityManager`, `JobInfo`, install and launch) and any log the app tags with its own id;
     * it MISSES a line the app writes under a bare tag like `OkHttp`.
     *
     * ERRORS AND FATALS ARE NEVER HIDDEN by the scope, whoever wrote them. A crash in a system
     * service is very often the reason the app under test is misbehaving, and a filter that buries
     * it would make this control worse than no control.
     */
    if (pkg && l.level !== 'E' && l.level !== 'F' && !l.raw.toLowerCase().includes(pkg)) return false;
    if (!needle) return true;
    return l.raw.toLowerCase().includes(needle);
  });
}

/**
 * Repaint the log without re-rendering the page.
 *
 * The log arrives five times a second. Putting it through `render()` would rebuild the cockpit — and
 * every rebuild under a pointer costs a click (see `render`), which on this screen could be the
 * Release button. So the dock owns its own node and this writes into it directly.
 */
/**
 * The time column of a LIVE log row, without the date.
 *
 * A live logcat line carries `09-14 07:24:51.444`, and the date is the same on every line of a
 * session you are watching right now — while the column it sits in is sized for a clock. On the farm
 * it wrapped every row onto two lines. The full stamp stays in the tooltip.
 */
export function clockOnly(t) {
  return String(t ?? '').replace(/^\d{2}-\d{2}\s+/, '');
}

/**
 * WHY THE LOG PANE IS EMPTY, when the device has logged something. Exported for the same reason as
 * `visibleLog`: the pane paints into its own node, out of a screen test's reach.
 *
 * Lines that match everything except the level chips are counted first (#345). "Nothing in the log
 * matches this filter" over lines that DO match, hidden by a level somebody turned off, sends them
 * to retype a search that was right.
 */
export function logEmptyMessage() {
  const hidden = visibleLog({ ignoreLevels: true }).length;
  if (hidden) {
    const one = hidden === 1;
    return `${hidden} line${one ? ' matches' : 's match'}, but the level buttons above hide ${one ? 'it' : 'them'}. `
      + `Turn a level back on to see ${one ? 'it' : 'them'}.`;
  }
  if (state.log.scope === 'app') {
    return `No line in this log names ${scopedPackage() || 'the installed build'}. Many devices tag their lines with a class name rather than a package, so "Everything" is usually the one to read.`;
  }
  return 'Nothing in the log matches this filter.';
}

function paintLog() {
  const body = $('logbody');
  if (!body) return;
  const matching = visibleLog();
  const rows = matching.slice(-600);
  /**
   * AN EMPTY PANE SAYS WHY IT IS EMPTY — D23's other half.
   *
   * The counter above already admits it is filtering ("260 hidden"), and that was not enough: the
   * thing a person looks at is the pane, and a blank pane reads as a broken feed however honest the
   * number beside it. This names the package, says no line mentions it, and points at the control
   * that fixes it — rather than leaving somebody to discover the scope buttons by accident.
   */
  const scopedOut = rows.length === 0 && state.log.lines.length > 0;
  body.replaceChildren(...(scopedOut
    ? [h('p', { class: 'help logempty' }, logEmptyMessage())]
    : rows.map((l) => h('div', { class: `logline l${l.level || 'X'}` },
        h('span', { class: 'log-t', text: clockOnly(l.time), title: l.time }),
        h('span', { class: 'log-l', text: l.level }),
        h('span', { class: 'log-g', text: l.tag }),
        h('span', { class: 'log-m', text: l.message }),
      ))));
  // The footer says how many of how many — a filtered pane that does not admit it is filtering is
  // how somebody concludes their app logged nothing. The tab badge is the same number.
  const count = $('logcount');
  if (count) {
    count.textContent = `${matching.length} of ${state.log.lines.length} lines \u00b7 `
      + (state.log.streaming ? 'streaming from the device' : 'stream paused');
  }
  const badge = $('dock-logcount');
  if (badge) badge.textContent = String(matching.length);
  const counts = levelCounts();
  for (const [k] of LEVEL_CHIPS) {
    const n = $(`lvn-${k}`);
    if (n) n.textContent = String(counts[k]);
  }
  paintFollow();
  if (state.log.follow) body.scrollTop = body.scrollHeight;
}

/** The Follow chip, painted — scrolling flips it many times a second and must not re-render. */
function paintFollow() {
  const b = $('logfollow');
  if (!b) return;
  b.textContent = state.log.follow ? 'Following' : 'Paused';
  b.className = `followchip${state.log.follow ? ' on' : ''}`;
  b.setAttribute('aria-pressed', state.log.follow ? 'true' : 'false');
}

function logcatDock(sess, live) {
  const device = deviceById(sess.deviceId);
  if (!(device?.capabilities || []).includes('logcat')) {
    // Absent rather than empty: this device genuinely produces no log through this path, and an
    // empty pane would read as a quiet device.
    return h('p', { class: 'help ws-note', text: 'This device does not declare the logcat capability, so nothing here would ever fill.' });
  }

  const pkg = scopedPackage();
  const counts = levelCounts();
  const matching = visibleLog();
  return h('div', { class: 'logdock' },
    h('div', { class: 'logbar' },
      /**
       * EACH CHIP CARRIES ITS OWN COUNT. Without it, turning Error on is a guess about whether you
       * are about to read fourteen lines or none. Painted by `paintLog` as lines arrive.
       */
      LEVEL_CHIPS.map(([k, label]) => h('button', {
        type: 'button',
        class: `levelchip lv${k}${state.log.levels[k] ? ' on' : ''}`,
        'aria-pressed': state.log.levels[k] ? 'true' : 'false',
        onclick: (e) => {
          state.log.levels = { ...state.log.levels, [k]: !state.log.levels[k] };
          e.currentTarget.classList.toggle('on', state.log.levels[k]);
          e.currentTarget.setAttribute('aria-pressed', state.log.levels[k] ? 'true' : 'false');
          paintLog();
        },
      }, label, h('span', { class: 'lv-n tnum', id: `lvn-${k}`, text: String(counts[k]) }))),
      h('input', {
        class: 'field logfilter', id: 'logfilter', type: 'search', value: state.log.filter,
        placeholder: 'Filter lines, tags, stack frames', 'aria-label': 'Filter the log',
        oninput: (e) => { state.log.filter = e.target.value; paintLog(); },
      }),
      /**
       * Scope, offered ONLY when there is a build to scope to. A "This app" button on a session
       * with nothing installed is a control that cannot do anything, and §27 does not allow one.
       */
      pkg ? [['app', 'This app'], ['all', 'Everything']].map(([v, label]) => h('button', {
        type: 'button',
        class: `levelchip scope${state.log.scope === v ? ' on' : ''}`,
        title: v === 'app'
          ? `Lines mentioning ${pkg}, plus every error and fatal whoever wrote it`
          : 'Every line the device produced',
        onclick: () => { state.log.scope = v; render(); },
      }, label)) : null,
      /**
       * FOLLOW IS THE SCROLL, and it says which state it is in. Scrolling up turns it off — an old
       * line you are reading must not be yanked away by a new one — and pressing it jumps back to
       * the newest. Pausing the STREAM is a different act, and has its own control in the footer.
       */
      h('button', {
        type: 'button', id: 'logfollow',
        class: `followchip${state.log.follow ? ' on' : ''}`,
        'aria-pressed': state.log.follow ? 'true' : 'false',
        onclick: () => { state.log.follow = !state.log.follow; paintLog(); },
      }, state.log.follow ? 'Following' : 'Paused'),
    ),
    h('div', {
      class: 'logbody mono', id: 'logbody',
      onscroll: (e) => {
        const el = e.target;
        const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        if (atEnd !== state.log.follow) { state.log.follow = atEnd; paintFollow(); }
      },
    }),
    h('div', { class: 'logfoot' },
      h('span', { class: 'caption tnum', id: 'logcount', text: `${matching.length} of ${state.log.lines.length} lines` }),
      h('span', { class: 'spacer' }),
      btn(state.log.streaming ? 'Pause stream' : 'Resume stream', 'tiny ghost', () => toggleLogcat(), { disabled: !live }),
      btn('Clear', 'tiny ghost', () => { state.log.lines = []; paintLog(); }),
      btn('Copy visible', 'tiny ghost', () => void copyVisibleLog()),
      btn('Download these lines', 'tiny ghost', () => downloadVisibleLog(sess)),
    ),
  );
}

async function copyVisibleLog() {
  const lines = visibleLog();
  try {
    await navigator.clipboard.writeText(lines.map((l) => l.raw).join('\n'));
    toast('Copied', `${lines.length} line${lines.length === 1 ? '' : 's'}`, 'ok');
  } catch {
    toast('Could not copy', 'The clipboard was refused. Select the lines instead.', 'bad');
  }
}

/**
 * THE LINES IN THIS TAB, not the device's log file — hence the label.
 *
 * The whole logcat becomes an artifact when the device is released, and Evidence offers it then. A
 * button here promising "logcat · 3.7 MB" on a live session would name a file that does not exist
 * yet, and the size beside it would be a number nobody measured.
 */
function downloadVisibleLog(sess) {
  const url = URL.createObjectURL(new Blob([visibleLog().map((l) => l.raw).join('\n')], { type: 'text/plain' }));
  const a = h('a', { href: url, download: `mfarm-${short(sess.id)}-logcat.txt` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toggleLogcat() {
  if (!state.live) { toast('Not connected', 'Open the live view first.', 'warn'); return; }
  if (state.log.streaming) {
    state.live.stopLogcat();
    state.log.streaming = false;
    // Recorded, so the auto-start above does not immediately undo this on the next state change.
    state.log.paused = true;
  } else {
    state.live.startLogcat();
    state.log.streaming = true;
    state.log.paused = false;
  }
  render();
}

/* ------------------------------------------------------------------ vitals and captures */

/**
 * The measured numbers, painted rather than rendered — same reason as the log.
 *
 * Frame rate is measured off `getStats`, never assumed. Snapshot/restore forces software rendering,
 * so the honest answer is single digits, and a UI implying otherwise would be selling the product on
 * something it does not do.
 */
/** The header's one line of stream health — sampled off the peer connection, never assumed. */
function streamText() {
  const s = state.liveStats;
  const path = !s.ice ? '\u2014' : s.ice === 'relay' ? 'relayed' : 'direct';
  return `${s.fps || '\u2014'} fps \u00b7 ${s.rtt == null ? '\u2014' : `${s.rtt} ms`} \u00b7 ${path}`;
}

function paintVitals() {
  const s = state.liveStats;
  const set = (id, text) => { const n = $(id); if (n) n.textContent = text; };
  set('vit-fps', s.fps ? `${s.fps} fps` : '—');
  set('vit-kbps', s.kbps ? `${s.kbps} kbit/s` : '—');
  set('vit-rtt', s.rtt == null ? '—' : `${s.rtt} ms`);
  set('vit-path', s.ice ? (s.ice === 'relay' ? 'relayed (TURN)' : `direct (${s.ice})`) : '—');
  // The header pill, painted for the same reason the rows above are: it changes every second, and
  // re-rendering the screen to move one number is what made the cockpit hitch.
  set('ws-stream', streamText());
}

function vitalsCard() {
  if (state.liveState !== 'streaming') return null;
  const row = (label, id) => h('div', { class: 'row between vit' },
    h('span', { class: 'caption', text: label }),
    h('span', { class: 'secondary tnum', id, text: '—' }),
  );
  return card('Stream', {},
    row('Frame rate', 'vit-fps'),
    row('Bitrate', 'vit-kbps'),
    row('Round trip', 'vit-rtt'),
    row('Path', 'vit-path'),
    // MEASURED, and it corrected an assumption this project had carried for months. The plan said
    // to expect single digits because snapshot-restore forces SwiftShader; a cold-booted Cuttlefish
    // on an n2-standard-16 actually streams at ~49 fps over a direct path. Say what the numbers are
    // for, not what they were predicted to be.
    h('p', { class: 'caption mt-sm', text: 'Rendering is software (SwiftShader), so frame rate depends on how busy the host is. `relayed (TURN)` means media is going through the relay, which costs egress; `direct` means it is not.' }),
  );
}

/** A captured screenshot at a size somebody can read, with its download beside it (#345). */
function shotPreview(s) {
  const d = $('dialog');
  fill(d,
    h('h2', { id: 'dialog-title', text: 'Screenshot' }),
    h('p', { class: 'help mt-xs', text: `Taken ${when(s.takenAt)}. Kept in this tab only.` }),
    h('img', { class: 'shot-full mt-md', src: s.url, alt: `Screenshot at ${s.takenAt}` }),
    h('div', { class: 'row end mt-xl' },
      h('a', { class: 'btn ghost', href: s.url, download: `mfarm-${s.takenAt.replace(/[:.]/g, '-')}.png` }, 'Download'),
      btn('Done', 'primary', closeOverlays),
    ),
  );
  d.hidden = false;
  $('scrim').hidden = false;
  openedDialog();
  d.querySelector('.btn.primary')?.focus();
}

/** How long a capture waits to hear it was kept before it says it was not. Settable for a test. */
let SHOT_KEEP_WAIT_MS = 20_000;
export function setShotKeepWait(ms) { SHOT_KEEP_WAIT_MS = ms; }

export function onScreenshotKept(sessionId, k) {
  const shot = state.shots.find((s) => s.id === k.id);
  // The late "not kept" never overrides an answer that came: only a capture still waiting takes it.
  if (k.late && shot?.kept !== 'pending') return;
  if (!k.artifactId) {
    if (shot) { shot.kept = 'failed'; shot.keepError = k.message || null; }
    scheduleRender();
    return;
  }
  state.shots = state.shots.filter((s) => s.id !== k.id);
  void loadArtifacts(sessionId, { again: true });
  scheduleRender();
}

function capturesCard() {
  if (!state.shots.length) return null;
  const failed = state.shots.filter((s) => s.kept === 'failed');
  const waiting = state.shots.some((s) => s.kept === 'pending');
  return card('Captured this session', { aside: h('span', { class: 'caption', text: `${state.shots.length}` }) },
    // A click ENLARGES (#345). It used to download at once, so the only way to read a 56px
    // thumbnail was to save a file first. Download is one press away, in the preview.
    h('div', { class: 'shotstrip' }, state.shots.map((s) => h('button', {
      class: 'shot', type: 'button', title: `${s.takenAt} — click to enlarge`,
      'aria-label': `Enlarge the screenshot taken at ${s.takenAt}`,
      onclick: () => shotPreview(s),
    }, h('img', { src: s.url, alt: `Screenshot at ${s.takenAt}` })))),
    /**
     * WHAT IS TRUE, AND NOTHING ELSE (#336). This said "There is no artifact store yet", which
     * described an earlier product: the farm stores a session's evidence, and the cards above read it
     * back. What is true is narrower. A capture taken here is held in this tab, and closing the
     * connection (a reload, or leaving this session) clears it. Keeping them with the session's
     * evidence is a feature, and waits for its turn.
     */
    // Since #336 a capture is stored with the evidence above; one listed here is on its way, or was
    // not kept (an older worker, or the store refused it) and says so.
    h('p', { class: 'caption mt-sm', text: failed.length
      ? `Not kept on the farm${failed[0].keepError ? ` (${failed[0].keepError})` : ''}: a reload loses ${failed.length === 1 ? 'it' : 'them'}. Download anything worth keeping.`
      : waiting ? 'Keeping it with this session’s evidence…' : 'Kept in this tab only: a reload loses them. Download anything worth keeping.' }),
  );
}

/**
 * AN ACTION IN FLIGHT — document 04 S3, and the bar that had to go.
 *
 * THIS PANEL USED TO DRAW AN INDETERMINATE PROGRESS BAR while an action was queued, two lines
 * underneath its own caption promising "You will see the outcome, not a progress bar". The page
 * contradicted itself, and the bar was the half that was lying: the control plane cannot dial a
 * worker, so an app verb has exactly two reportable states — queued, and finished. A 32% sliver
 * sweeping left to right depicted progress that nobody had reported and nobody could report.
 *
 * Document 04 is explicit about it: *"There is no running state for this. The worker reports an
 * outcome when it is done, so the console shows you a queued verb and then a result — never a bar.
 * A filling bar here would be the one lie that discredits the other five."*
 *
 * WHAT REPLACES IT IS A BREATHING MARK, not a smaller bar. Something has to say the page is alive
 * and waiting rather than stuck — but it must not imply a position along a journey. A pulse has no
 * extent, so it cannot be read as 40% done.
 *
 * A REAL PERCENTAGE IS STILL WELCOME. If a byte count ever arrives on the action, the bar comes
 * back and is legitimate the moment it is measuring something. That is the whole rule: not "no
 * bars", but "no bar without a number behind it".
 */
/**
 * "YOU ASKED FOR AN X1 PRO. YOU HAVE AN UNPROFILED DEVICE." — document 08's handover panel.
 *
 * The other half of the substitution story. The Fleet's notice fires BEFORE you start, when the
 * only free device is the wrong shape and you still have a choice; this one fires AFTER, when a
 * session already holds a device that is not the class it asked for.
 *
 * WHEN IT CAN ACTUALLY HAPPEN, because a panel that cannot appear is worse than no panel. Since
 * ADR-0025 the console always constrains, so a console-started session cannot land here — the
 * allocator queues instead of substituting. What CAN: a session started by the CLI, a WebDriver
 * suite, or any caller that named a class and accepted a substitute, then opened in the console.
 * The data is `constraints->>'profile'`, which the API now returns as `requestedProfile`.
 *
 * NO NOTICE WITHOUT AN ASK. A caller that named no class asked for nothing in particular and
 * cannot have been disappointed, so `matchedProfile` gates the whole thing.
 */
function handoverNotice(sess) {
  if (!sess?.matchedProfile || !sess.deviceId) return null;
  const got = deviceById(sess.deviceId);
  if (!got) return null;

  const asked = sess.requestedProfile ?? null;
  const gotClass = got.profile ?? null;
  if (asked === gotClass) return null;

  // Name the class that was asked for, from any device that is in it — the profile id alone
  // ("mfarm-x1-pro") is an internal handle and the copy deck forbids it in prose.
  const exemplar = state.devices.find((d) => (d.profile ?? null) === asked);
  const askedName = exemplar ? deviceName(exemplar) : (asked || 'an unprofiled device');

  const gotShape = geometryText(got) ? `${got.screen.width} \u00d7 ${got.screen.height}` : 'a different screen';
  const askedShape = exemplar && geometryText(exemplar)
    ? `${exemplar.screen.width} \u00d7 ${exemplar.screen.height}` : null;

  return h('section', { class: 'card gate waiting' },
    h('p', { class: 'card-title', text: `You asked for ${askedName}. You have ${deviceName(got)}.` }),
    h('p', { class: 'help' },
      'Its screen is ', h('code', { text: gotShape }),
      askedShape ? [', not ', h('code', { text: askedShape })] : null,
      '. Everything works, but any layout you are testing will render differently.'),
    h('div', { class: 'row tight mt-lg' },
      // "Keep it" dismisses nothing — the session is already yours. It acknowledges, and the
      // acknowledgement is per-session so it does not come back on the next render.
      btn('Keep it', 'ghost', () => { state.acceptedHandover = sess.id; render(); }),
      btn(`Release and queue for ${askedName}`, 'primary', () => releaseAndRequeue(sess, exemplar)),
    ),
  );
}

/**
 * Give the wrong device back and ask again for the right class.
 *
 * TWO CALLS, IN THIS ORDER, and the order is the whole of it: release first, so the device this
 * person is not using goes back to the pool where somebody else can have it, and only then queue.
 * Queueing first would hold two devices' worth of capacity for one person.
 */
async function releaseAndRequeue(sess, exemplar) {
  try {
    await api(`/v1/sessions/${encodeURIComponent(sess.id)}`, { method: 'DELETE' });
    await refreshAll();
    if (exemplar) startSession(exemplar);
    else toast('Released', 'The class you asked for is not in this fleet any more.', 'warn');
  } catch (e) {
    toast('Could not release the device', e.message, 'bad');
  }
}

/**
 * WAITING, EXPLAINED — document 04's queued state.
 *
 * Beside the frame rather than on it: the frame is deliberately unresolved here, and a blur applies
 * to every descendant, so a sentence placed inside it would be blurred along with the thing it is
 * explaining. That is not a CSS accident to work around, it is the design's own arrangement — there
 * is nothing on the panel to annotate until a device is claimed.
 *
 * A POSITION, AND NO ESTIMATE. The rank is real: it is this session's place in the queue the
 * console already lists. The ETA is not, for the reason `fleetHeadline` and the queue card both
 * give — the soonest lease to expire is only an upper bound, because a holder can release early and
 * anyone ahead of you takes the device first. Three places now carry that reasoning and they must
 * not drift.
 */
function queuedNote(sess) {
  if (sess.state !== 'QUEUED') return null;
  const q = queuedSessions();
  const at = q.findIndex((x) => x.id === sess.id);
  const ahead = at > 0 ? at : 0;

  return h('section', { class: 'card gate waiting' },
    h('div', { class: 'card-head' },
      h('p', { class: 'card-title', text: at < 0
        ? 'Waiting for a device'
        : at === 0 ? 'Next in line' : `${ordinal(at + 1)} in line` }),
      h('span', { class: 'pill-at', text: `asked ${ago(sess.createdAt)}` })),
    h('p', { class: 'help' },
      ahead
        ? `${ahead} ${ahead === 1 ? 'session is' : 'sessions are'} ahead of you. `
        : 'You are first. ',
      'The farm hands a device over the moment a lease ends, and this page moves on by itself \u2014 '
      + 'there is nothing to press and nothing to watch for.'),
    h('p', { class: 'caption mt-md', text:
      'No estimate: the soonest lease to expire is only an upper bound, because a holder can '
      + 'release early and anyone ahead of you takes the device first.' }),
  );
}

/** `1st`, `2nd`, `3rd`. Small, and the alternative is "Position 3", which reads like a rank in a table. */
function ordinal(n) {
  const rest = n % 100;
  if (rest >= 11 && rest <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
}

/**
 * WHAT THE SESSION LEFT BEHIND — document 04 S4.
 *
 * Four numbers under a frame that stays exactly where it was. The frame not being replaced is the
 * point of the state, and it already behaves that way (`state.stage` is never unmounted); what was
 * missing is the accounting, and it is the accounting somebody actually wants: how much of the
 * lease they used, what they sent, what was kept, and whether the device came back clean.
 *
 * "reset from snapshot" IS NOT ASSUMED. Every device declares which of ADR-0012's three resets it
 * has, and a device with none is a real thing on this farm — writing "reset from snapshot" under a
 * session on an install-reset handset would be a sentence about a mechanism that did not run.
 *
 * And the offer at the end names the CLASS, not the device: ADR-0025 constrains allocation to a
 * class and promises nothing about which unit, so "Start another MFARM X1 Pro" is exactly the
 * promise the allocator can keep.
 */
/**
 * THE RESET TILE SAYS IT IN A WORD THAT FITS (#345). It used to print the capability minus
 * "-reset", and "snapshot" in a 17px monospace tile 96px wide came out as "snapsh…". The value is a
 * word of six letters at most; the label underneath says what it means, and the full capability is
 * on hover for whoever wants ADR-0012's name for it.
 */
export function resetTile(reset) {
  const known = {
    'snapshot-reset': { value: 'full', label: 'reset · whole device' },
    'session-reset': { value: 'data', label: 'reset · app data cleared' },
    'install-reset': { value: 'apps', label: 'reset · installs removed' },
  };
  if (reset === 'none declared') return { value: 'none', label: 'no reset declared', title: 'This device declares no reset.' };
  if (reset === 'not reported') return { value: '—', label: 'reset not reported', title: 'The device is no longer in the fleet list.' };
  if (known[reset]) return { ...known[reset], title: reset };
  // More than one declared: ADR-0012 says that cannot be true, so it is shown, not resolved.
  return { value: 'mixed', label: 'reset · conflicting', title: reset };
}

function endedSummary(sess, live) {
  if (live || sess.state === 'QUEUED') return null;
  const device = deviceById(sess.deviceId);
  const acts = actionsFor(sess.id);
  const arts = state.artifacts.sessionId === sess.id ? state.artifacts.items : [];
  const reset = device ? resetStory(device) : 'not reported';

  const stat = (value, label) => h('div', { class: 'endstat' },
    h('span', { class: 'endstat-v tnum', text: value }),
    h('span', { class: 'endstat-l', text: label }));

  return h('section', { class: 'card ended' },
    /**
     * WHO ENDED IT, WHEN, AND HOW LONG IT RAN — document 04 S4's own copy, and it leads.
     *
     * "Session ended" is the state, and the state is the least useful thing to tell somebody
     * looking at a screen that has stopped: they can see it stopped. What they cannot see is
     * whether they released it or the farm expired it, how much of the lease they used, and whether
     * the device came back clean. It reads over the numbers rather than under them because it is
     * the sentence that makes them mean something.
     */
    h('p', { class: 'help ended-lead', text: endedSentence(sess) }),
    h('div', { class: 'endstats' },
      stat(duration(sess.startedAt || sess.createdAt, sess.endedAt), 'held for'),
      stat(String(acts.length), acts.length === 1 ? 'action' : 'actions'),
      stat(String(arts.length), arts.length === 1 ? 'artifact' : 'artifacts'),
      (() => {
        const t = resetTile(reset);
        const el = stat(t.value, t.label);
        el.title = t.title;
        return el;
      })(),
    ),
    device && device.state === 'READY'
      ? h('div', { class: 'row tight mt-lg' },
          btn(`Start another ${deviceName(device)}`, 'primary', () => startSession(device)))
      // Not offered when the class has nothing free: the button would queue somebody who has just
      // finished, which is the "Join the queue" mistake from entry 51 in a different place.
      : device
        ? h('p', { class: 'caption mt-lg', text: `No ${deviceName(device)} is free right now. Starting one from the Fleet will queue you.` })
        : null,
  );
}

/** What a finished action is called, in the tense it finished in. */
const OUTCOME_VERB = { install: 'Installed', launch: 'Launched', uninstall: 'Uninstalled' };

function actionStatusStrip() {
  const a = state.action;
  if (!a) return null;
  const meta = ACTION_STATE[a.state] || { label: a.state, tone: '' };
  const queued = a.state === 'PENDING';

  // Only when the worker actually reports bytes. `bytesTotal` is not sent by any worker today, and
  // the panel above is the design until one does — see document 04 S3's "WITH BYTE PROGRESS".
  const measured = queued && a.bytesTotal > 0 && a.bytesDone >= 0;
  const pct = measured ? Math.round((a.bytesDone / a.bytesTotal) * 100) : null;

  /**
   * "confirmed by worker · 00:14 · 8.2s after queueing".
   *
   * The gap between asking and hearing back is the number worth showing: it is the heartbeat
   * interval a person is learning to expect, and it turns "that felt slow" into a figure. Computed
   * only when both timestamps exist — an action that finished without a `requestedAt` is a row
   * from before the column existed, and inventing a duration for it would be worse than omitting.
   */
  const gap = a.finishedAt && a.requestedAt
    ? (new Date(a.finishedAt) - new Date(a.requestedAt)) / 1000
    : null;

  return h('div', { class: 'inset actionstrip' },
    h('div', { class: 'row tight' },
      // `breathe` on a queued action, `live` never: `live` is the pulse that means "a stream is
      // arriving", and this is the opposite — nothing is arriving, and that is expected.
      h('span', { class: `dot ${meta.tone} ${queued ? 'breathe' : ''}`.trim() }),
      h('span', { class: 'secondary', text: queued
        ? `${KIND_LABEL[a.kind] || a.kind}ing ${a.app?.label || a.app?.packageName || short(a.appId)}`.replace(/^Installing/, 'Installing')
        : `${KIND_LABEL[a.kind] || a.kind} — ${meta.label.toLowerCase()}` }),
    ),
    queued
      ? [
        h('p', { class: 'meta', text: "Queued for the worker's next heartbeat." }),
        measured
          ? h('div', { class: 'stack tight mt-xs' },
              h('div', { class: 'bar' }, h('i', { style: { width: `${pct}%` } })),
              h('p', { class: 'meta tnum', text: `${bytes(a.bytesDone)} / ${bytes(a.bytesTotal)} · ${pct}%` }))
          : null,
      ]
      : [
        // The past-tense verb is the headline — "Installed", "Launched" — with the machine detail
        // underneath. Document 04's outcome block leads with what happened, not with who said so.
        h('p', { class: a.state === 'FAILED' ? 'meta bad-text' : 'meta ok-text',
          text: a.error || (a.state === 'DONE' ? `${OUTCOME_VERB[a.kind] || 'Done'}` : '') }),
        h('p', { class: 'meta tnum', text: [
          a.finishedAt ? new Date(a.finishedAt).toLocaleTimeString() : null,
          gap !== null ? `${gap.toFixed(1)}s after queueing` : null,
        ].filter(Boolean).join(' \u00b7 ') }),
      ],
    h('p', { class: 'meta', text: a.app?.packageName || short(a.appId) }),
  );
}

function toolsCard(sess, live) {
  const device = deviceById(sess.deviceId);
  const canInstall = (device?.capabilities || []).includes('app-install');
  const picked = state.apps.find((a) => a.id === state.pickedApp) || state.apps[0] || null;

  return card('Tools', {},
    // Three states, not two. `!live` was standing in for "ended" here exactly as it was in the
    // stage overlay, so a person waiting in the queue was told their session had ended.
    sess.state === 'QUEUED'
      ? h('p', { class: 'help', text: 'No device has been allocated yet, so there is nothing to send to. These become available the moment the farm hands one over.' })
      : !live
        ? h('div', { class: 'stack tight' },
            h('p', { class: 'help', text: 'This session has ended. Nothing can be sent to the device.' }),
            /**
             * The only destructive control on this screen, and it is here rather than beside the
             * evidence for a reason: deleting the RECORD is a different act from deleting the
             * files, and putting them side by side invites the heavier one to be pressed by
             * accident. Admin only, for the same reason shortening retention is.
             */
            isOrgAdmin()
              ? btn('Delete this session', 'tiny ghost', () => askPurgeSession(sess),
                  { title: 'Removes the session and its evidence from the record. Usage is kept.' })
              : null,
          )
        : !state.apps.length
          ? empty('No builds yet.', 'Upload an APK on the Apps screen first.')
          : !canInstall
          // Not a disabled button with a tooltip: the API refuses this with `capability_missing`,
          // so the honest UI is a sentence and a route to the thing that does work.
          ? h('p', { class: 'help', text: 'This device does not declare the app-install capability, so the API will refuse install, launch and uninstall. WebDriver still reaches it.' })
          : [
              h('select', {
                class: 'field',
                onchange: (e) => { state.pickedApp = e.target.value; render(); },
              }, state.apps.map((a) => h('option', {
                value: a.id,
                selected: picked?.id === a.id,
                text: `${a.label || a.packageName} ${a.versionName || ''}`.trim(),
              }))),
              h('div', { class: 'toolgrid mt-sm' },
                btn('Install', 'primary', () => picked && runAction(picked, 'install')),
                btn('Launch', '', () => picked && runAction(picked, 'launch')),
                btn('Uninstall', 'ghost', () => picked && runAction(picked, 'uninstall')),
                btn('Open Apps', 'ghost', () => go('#/apps')),
              ),
              /**
               * The second sentence is the one that earns its place.
               *
               * "You will see the outcome, not a progress bar" sets the expectation this console
               * is built around: the control plane cannot dial a worker, so an app verb has
               * exactly two reportable states — queued, and finished. A spinner between them would
               * be depicting progress nobody reported, which is the failure mode every other
               * sentence in this product is written to avoid.
               */
              h('p', { class: 'caption mt-sm', text: 'Each verb is queued and carried down on the worker’s next heartbeat, usually within 10 seconds. You will see the outcome, not a progress bar.' }),
              actionStatusStrip(),
            ],
    // Text goes down the WebRTC input channel as key events, so it needs no endpoint and no
    // capability beyond the live view being open — which is exactly when it is shown.
    live && state.liveState === 'streaming'
      ? h('div', { class: 'stack tight mt-md' },
          h('p', { class: 'micro', text: 'Type on the device' }),
          h('form', {
            class: 'row tight',
            onsubmit: (e) => { e.preventDefault(); sendTypedText(e.target.elements.txt); },
          },
            h('input', { class: 'field', name: 'txt', placeholder: 'Text to type', autocomplete: 'off' }),
            btn('Send', '', null, {}),
          ),
          h('p', { class: 'caption', text: 'Sent as key events, the same as typing with the device focused. Clicking the screen and typing works too.' }),
        )
      : null,
    // Record, rotate and clear-app-data are in the design and have no implementation. They are
    // absent rather than disabled: a greyed button implies a permission problem, when the truth is
    // that no worker method exists behind them.
  );
}

/**
 * Type a string on the device.
 *
 * Goes through the WebRTC input channel one key at a time rather than through the data plane's
 * `text` verb, and the difference is not stylistic: `text` shells out to `adb shell input text`,
 * which costs a round trip per call and mangles anything with a space or a quote. Key events are
 * what a keyboard produces, so the device treats them identically to real typing.
 */
function sendTypedText(input) {
  const value = input?.value || '';
  if (!value || !state.live) return;
  const channel = state.live.input;
  if (channel?.readyState !== 'open') { toast('Not connected', 'The device input channel is not open.', 'warn'); return; }
  for (const ch of value) {
    // DOM `code` values, which is what Cuttlefish's input handler expects — it maps the code, not
    // the character. Anything outside this map is skipped rather than sent as something else.
    const code = /[a-z]/i.test(ch) ? `Key${ch.toUpperCase()}`
      : /[0-9]/.test(ch) ? `Digit${ch}`
      : ch === ' ' ? 'Space'
      : ch === '.' ? 'Period'
      : ch === ',' ? 'Comma'
      : ch === '-' ? 'Minus'
      : ch === '@' ? 'Digit2'
      : null;
    if (!code) continue;
    channel.send(JSON.stringify({ type: 'keyboard', keycode: code, event_type: 'keydown' }));
    channel.send(JSON.stringify({ type: 'keyboard', keycode: code, event_type: 'keyup' }));
  }
  input.value = '';
}

/**
 * A data-plane route as the socket address a program outside the farm dials (#337).
 *
 * `browserEndpoint` is a same-origin path (`/dp/<hostId>`) that this console's TLS ingress proxies
 * to the worker, or a full URL where `DATA_PLANE_PUBLIC_BASE` names one. Resolved against the page,
 * with the scheme a WebSocket takes.
 */
export function dataPlaneAddress(path, origin = location.origin) {
  if (!path) return null;
  const u = new URL(path, origin);
  if (u.protocol === 'https:') u.protocol = 'wss:';
  else if (u.protocol === 'http:') u.protocol = 'ws:';
  return u.toString();
}

/**
 * WHERE A SUITE CONNECTS. The data plane row used to show `dataPlane.endpoint`, the host's own
 * address on the farm's network (`ws://10.160.0.2:8080` on mfarm-cloud): nobody outside the VPC can
 * open it, a page served over HTTPS cannot open plain `ws://`, and it told every tenant the farm's
 * internal addressing (#337). It shows the public route now. A fleet operator, who debugs hosts,
 * also sees the internal one, labelled as such.
 */
function connectCard(sess) {
  const dp = sess.dataPlane;
  const publicAddress = dataPlaneAddress(dp?.browserEndpoint);
  return card('Connect to this device', {},
    h('div', { class: 'stack tight' },
      h('p', { class: 'micro', text: 'WebDriver' }),
      copyrow(webdriverUrl()),
      h('p', { class: 'micro mt-xs', text: 'Session id' }),
      copyrow(sess.id),
      dp && publicAddress ? [
        h('p', { class: 'micro mt-xs', text: 'Data plane' }),
        copyrow(publicAddress),
        state.me?.operator && dp.endpoint ? [
          h('p', { class: 'micro mt-xs', text: 'Data plane, on the farm\u2019s network' }),
          copyrow(dp.endpoint),
          h('p', { class: 'caption', text: 'Shown to fleet operators only. It is the host\u2019s own address, which only a machine inside the farm can dial.' }),
        ] : null,
        h('p', { class: 'caption', text: `Token issued for ${dp.expiresInSeconds}s. Re-open this page to mint a fresh one.` }),
      ] : h('p', { class: 'caption mt-xs', text: 'No data-plane coordinates: the session holds no device, or its host has not reported an endpoint.' }),
      h('p', { class: 'caption' },
        'Bind a suite to this exact session with ',
        h('code', { text: `mfarm:bindSessionId = ${short(sess.id)}…` }),
      ),
    ),
  );
}

/**
 * The steps this session ran (migration 041).
 *
 * Paged at 500 rather than fetched whole. A long suite produces thousands of commands and a screen
 * that asks for all of them is a screen that times out on the run most worth reading — which would
 * be the exact opposite of what this card is for.
 */
async function loadCommands(sessionId) {
  if (state.commands.sessionId === sessionId && state.commands.loaded) return;
  state.commands = { sessionId, items: [], truncated: false, loaded: false, expanded: new Set() };
  try {
    const out = await api(`/v1/sessions/${encodeURIComponent(sessionId)}/commands?limit=500`);
    if (state.commands.sessionId !== sessionId) return;
    state.commands = {
      sessionId, items: out.commands || [], truncated: Boolean(out.nextAfter), loaded: true,
      // A FRESH SET PER LOAD, which is also how a run opened on one session stops being open on
      // the next: `seq` restarts at 1 for every session, so carrying the set over would silently
      // expand an unrelated run.
      expanded: new Set(),
    };
  } catch {
    if (state.commands.sessionId !== sessionId) return;
    state.commands = { sessionId, items: [], truncated: false, loaded: true, expanded: new Set() };
  }
}

/**
 * THE STEPS, WITH THE FAILING ONES IN RED (migration 041).
 *
 * The thing every commercial farm puts at the centre of this screen, and the thing MFARM could not
 * show until the hub started writing down what it forwards. A red run's question is "which step",
 * and until now the only answer was a message the suite happened to include.
 *
 * ---------------------------------------------------------------- what is shown, and what is not
 *
 * Method, path, status and duration. **No selectors, no test data, no request bodies** — the hub
 * does not store them (ADR-0029) and so this cannot show them. That is a deliberate limit worth
 * knowing while reading the card: `POST element` tells you a lookup failed, not what it looked for.
 *
 * FAILURES FIRST IS **NOT** WHAT THIS DOES, unlike the run screen's Failures card. A step list read
 * out of order is not a step list — the value is in what came immediately before the red one — so
 * the order is the order they ran, and the summary line above carries the count.
 */
/**
 * Consecutive identical commands, gathered into runs.
 *
 * TWO KINDS OF NOISE, AND THEY NEED DIFFERENT TREATMENT. The first version of this folded only
 * SUCCESSES, on the reasoning that a failed step is the row the table exists for. Then a real trace
 * from this farm showed what an Appium suite actually produces:
 *
 *   1 POST element  no such element   ← a WebDriverWait, polling
 *   2 POST element  no such element
 *   3 POST element  no such element
 *   4 POST element  200               ← the element arrived
 *
 * — and one session in the register has EIGHTEEN of those in a row. The dominant noise in a real
 * suite is repeated FAILED lookups, so a rule that only folded successes fixed the complaint on
 * paper and not on any trace this farm has.
 *
 * So failures fold too, with one difference that carries the whole argument: **the LAST failure of
 * a run is always shown.** In a polling wait it is the attempt the suite acted on — the one that
 * returned before the element appeared, or the one where it gave up. The twelve before it are the
 * wait working. For successes there is no such special member, so the run folds whole.
 *
 * A SLOW STEP STILL BREAKS A RUN, in both kinds. The slow threshold exists to surface a click that
 * took nine seconds, and hiding it inside "×12" would undo that.
 *
 * Grouped on `method + path` AND on whether it failed. Two calls that returned 200 and 404 are not
 * the same step even where the request was identical, and a run must not span the moment a wait
 * started succeeding.
 */
function groupSteps(steps, slowMs) {
  const out = [];
  for (const c of steps) {
    const key = `${c.method} ${c.path || '/'}`;
    const failed = Boolean(c.failed);
    // Slow is never foldable, whichever kind it is.
    const collapsible = !(c.durationMs >= slowMs);
    const last = out[out.length - 1];
    if (collapsible && last?.collapsible && last.key === key && last.failed === failed) {
      last.items.push(c);
    } else {
      out.push({ key, collapsible, failed, items: [c] });
    }
  }
  return out;
}

/**
 * What a run renders as: the folded part, and the members that stay visible.
 *
 * The asymmetry is the point — see `groupSteps`. A failed run keeps its last member, because in a
 * polling wait that is the attempt that mattered. A successful run has no such member.
 */
function splitRun(group) {
  return group.failed
    ? { folded: group.items.slice(0, -1), shown: group.items.slice(-1) }
    : { folded: group.items, shown: [] };
}

/** One ordinary step row. */
function stepRow(c, slowMs) {
  return h('tr', { class: c.failed ? 'step-bad' : '' },
    h('td', { class: 'tnum caption', text: String(c.seq) }),
    h('td', null, h('code', { text: `${c.method} ${c.path || '/'}` })),
    h('td', null, c.failed
      // The W3C code where there is one; the bare status otherwise. A step that never got an answer
      // has neither, and "no answer" is the most important thing this table can say — it means the
      // device stopped talking, not that the test failed.
      ? pill(c.error || (c.status === null ? 'no answer' : String(c.status)), 'bad')
      : h('span', { class: 'caption tnum', text: String(c.status) })),
    h('td', { class: `tnum ${c.durationMs >= slowMs ? 'step-slow' : 'caption'}`,
              text: c.durationMs == null ? '—' : `${c.durationMs}ms` }),
    h('td', { class: 'caption', text: new Date(c.startedAt).toLocaleTimeString() }),
  );
}

/**
 * A run of identical successes, as one row that can be opened.
 *
 * IT REPORTS THE SLOWEST OF THE RUN, not the total. A total answers "how long did twelve screenshots
 * take", which nobody asks; the slowest answers "was any of these the problem", which is the
 * question the table is for — and because slow steps break a run, this figure is always under the
 * threshold and is therefore a statement that none of them was interesting.
 */
function stepRunRow(group, folded, slowMs) {
  const first = folded[0];
  const last = folded[folded.length - 1];
  const slowest = Math.max(...folded.map((c) => c.durationMs ?? 0));
  return h('tr', { class: 'step-run' },
    h('td', { class: 'tnum caption', text: `${first.seq}–${last.seq}` }),
    h('td', null,
      h('button', {
        class: 'linkish', type: 'button',
        title: 'Show each of these steps',
        onclick: () => { state.commands.expanded.add(group.items[0].seq); render(); },
      }, h('code', { text: group.key }), h('span', { class: 'caption', text: ` ×${folded.length}` }))),
    /**
     * A FOLDED FAILURE RUN SAYS SO IN WORDS, not with the red pill an individual failure gets. Red
     * is reserved for a step somebody should look at, and the whole claim of this row is that these
     * are the ones they should not — the attempt that mattered is on the line below, still red.
     */
    h('td', null, h('span', { class: 'caption',
      text: group.failed ? `${first.error || first.status} — while waiting` : String(first.status) })),
    h('td', { class: 'tnum caption', text: `${slowest}ms max` }),
    h('td', { class: 'caption', text: new Date(first.startedAt).toLocaleTimeString() }),
  );
}

function stepsCard(sess) {
  const id = sess.id;
  if (state.commands.sessionId !== id || !state.commands.loaded) {
    void loadCommands(id).then(scheduleRender);
  }
  const mine = state.commands.sessionId === id;
  const loaded = mine && state.commands.loaded;
  const steps = mine ? state.commands.items : [];
  const failed = steps.filter((c) => c.failed);

  /**
   * A SLOW STEP IS WORTH SEEING even when it succeeded — a click that took nine seconds is usually
   * the thing before the failure, not a curiosity. Threshold, not a percentile: a percentile on a
   * suite of mostly-fast commands would flag noise on a healthy run.
   */
  const SLOW_MS = 3000;

  /**
   * At least this many identical successes before they become one row.
   *
   * Two is not noise; nine `GET screenshot 200` in a row is, and on a real suite it is hundreds with
   * the one interesting step buried among them. Three is the smallest number where collapsing
   * removes more than it hides.
   */
  const RUN_MIN = 3;

  const groups = groupSteps(steps, SLOW_MS);
  const hiddenCount = groups.reduce((n, g) => {
    const { folded } = splitRun(g);
    if (!g.collapsible || folded.length < RUN_MIN) return n;
    if (state.commands.expanded.has(g.items[0].seq)) return n;
    // `folded.length` rows become one, so `- 1`. A failed run's surviving last member is in
    // `shown` and was never part of this count.
    return n + folded.length - 1;
  }, 0);

  return card('Steps', {
    /**
     * THE COUNT IS ALWAYS THE REAL ONE. Collapsing rows must not change how many steps this session
     * is reported to have — a table that quietly says "14 steps" when the suite made 60 is a worse
     * defect than the noise it was folding away. The hidden figure is stated separately.
     */
    aside: h('span', { class: 'caption', text: !loaded
      ? 'loading…'
      : `${steps.length}${state.commands.truncated ? '+' : ''} step${steps.length === 1 ? '' : 's'}`
        + (failed.length ? `, ${failed.length} failed` : '')
        // "rows hidden", not "repeats folded": a folded run of seven shows "×7" on its own row, so
        // a summary also saying "7" invites the reader to think those are different sevens. This
        // number is the one thing the other is not — how many table rows are missing.
        + (hiddenCount ? `, ${hiddenCount} row${hiddenCount === 1 ? '' : 's'} hidden` : '') }),
  },
    !loaded
      ? h('p', { class: 'caption', text: 'Loading…' })
      : steps.length
        ? h('div', {},
            h('div', { class: 'tablewrap' }, h('table', { class: 'table wide steps' },
              h('thead', null, h('tr', null,
                ['#', 'Command', 'Status', 'Took', 'At'].map((t) => h('th', { text: t })))),
              h('tbody', null, groups.map((g) => {
                const { folded, shown } = splitRun(g);
                const fold = g.collapsible
                  && folded.length >= RUN_MIN
                  && !state.commands.expanded.has(g.items[0].seq);
                return fold
                  ? [stepRunRow(g, folded, SLOW_MS), ...shown.map((c) => stepRow(c, SLOW_MS))]
                  : g.items.map((c) => stepRow(c, SLOW_MS));
              })),
            )),
            state.commands.truncated
              ? h('p', { class: 'caption mt-md', text:
                  'Only the first 500 steps are shown. The rest are on '
                  + `GET /v1/sessions/${id}/commands.` })
              : null,
            h('p', { class: 'caption mt-md', text:
              'MFARM records what each command WAS, never what it carried \u2014 selectors, test '
              + 'data and passwords live in the request body and are not stored.' }),
          )
        : h('p', { class: 'caption', text:
            'No WebDriver commands were recorded. A session driven from this console, or one whose '
            + 'steps have passed their retention window, has none.' }),
  );
}

/**
 * What the finished run left behind (migration 019).
 *
 * IN THE COCKPIT, not on a screen of its own, because `#/sessions/<id>` already routes here — the
 * cockpit IS the session detail view and has always handled an ended session, which is exactly when
 * evidence exists.
 *
 * The capture happens when the device is RELEASED AND RESET: the worker takes a final screenshot
 * and dumps the log just before wiping it. So a live session legitimately has nothing here yet, and
 * saying that is different from saying there is nothing — an empty card during a running session
 * would read as a loss.
 */

/**
 * The recording, and the one control that makes it worth more than a screenshot.
 *
 * NOT A VIDEO PLAYER. `<video controls>` is the browser's, and it already has play, pause, a
 * scrubber, a clock and fullscreen — all of them better than a reimplementation, all of them
 * keyboard-accessible, none of them our code to keep working. What this file adds is the ONE thing
 * the browser cannot know: where in these minutes the test went red.
 *
 * `preload="metadata"` rather than `auto`: a session screen must not pull forty megabytes because
 * somebody opened it. The duration and the scrubber need the header, and the rest arrives when
 * play is pressed — which is what the blob route's range support is for.
 *
 * THE SEEK MATH, AND ITS HONEST ERROR. A WebM stamps its first frame at zero, so a video position
 * is `reportedAt - startedAt`, both wall clock, with `startedAt` carried on the artifact's context
 * from the moment `record_cvd start` returned. Two things make that approximate and neither is
 * hidden here:
 *
 *   - the anchor is accurate to about a frame interval, not a millisecond (docs/VIDEO_EVIDENCE.md);
 *   - `reportedAt` is when the SUITE POSTED the failure, which is after the assertion actually
 *     fired — by however long the suite took to notice and report.
 *
 * Both errors point the same way: the true moment is a little EARLIER than the number. So the seek
 * lands `LEAD_IN` seconds before it, which is also what a person wants anyway — the question is
 * "what happened immediately before this failed", not "what did the failure look like".
 */
const FAILURE_LEAD_IN_SECONDS = 5;

/**
 * Where in the recording a reported failure lands, in seconds — or null when it cannot be known.
 *
 * ONE PIECE OF ARITHMETIC, USED BY TWO CARDS. The failure card at the top of the page and the
 * player at the bottom must never disagree about when something happened, and two copies of a
 * subtraction is how they would come to.
 *
 * Both ends are approximate in the SAME direction — the anchor to about a frame interval, and
 * `reportedAt` by however long the suite took to notice and post — so the result is deliberately
 * pulled back by `FAILURE_LEAD_IN_SECONDS`. That is also what a person wants: the question is what
 * happened immediately BEFORE the failure, not what the failure looked like.
 */
export function failureOffsetSeconds(video, failure) {
  const startedAt = video?.context?.startedAt ? Date.parse(video.context.startedAt) : NaN;
  const at = failure?.reportedAt ? Date.parse(failure.reportedAt) : NaN;
  if (!Number.isFinite(startedAt) || !Number.isFinite(at)) return null;
  return Math.max(0, (at - startedAt) / 1000 - FAILURE_LEAD_IN_SECONDS);
}

/**
 * mm:ss, for a position inside a recording.
 *
 * FLOOR, NOT ROUND, so this agrees with the player sitting beside it. `<video>` renders its own
 * clock by truncating, so a 23.6-second recording reads `0:23` in the controls — and rounding here
 * put "0:24 of the session" directly above it. Two numbers describing the same recording, differing
 * by one, on one card.
 */
function clockText(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Send the player to a failure, from anywhere on the page.
 *
 * Found by id rather than held in a closure because the CALLER is a card rendered above the player
 * and re-rendered independently of it. `scrollIntoView` first: seeking a video the person cannot
 * see looks exactly like a button that does nothing.
 */
function watchFailureAt(seconds) {
  // The recording is on the Evidence tab. A hidden <video> would seek and play where nobody sees it.
  if (state.route.name === 'cockpit' && state.dock !== 'evidence') { state.dock = 'evidence'; render(); }
  const el = document.getElementById('evidence-video');
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (typeof el.fastSeek === 'function') el.fastSeek(seconds); else el.currentTime = seconds;
  void el.play().catch(() => { /* autoplay policy; the scrubber has moved regardless */ });
}

/* ---------------------------------------------------------------------------- test rows */

/**
 * The tests one session reported, by name (migration 021, rendered 2026-09-12).
 *
 * THE GAP THIS CLOSES, stated precisely because `docs/STATUS.md` once overstated it. With ONE TEST
 * PER SESSION — the LambdaTest shape, one Appium session per Cucumber scenario — the run screen's
 * Sessions table already names every test, passing ones included, because the session carries the
 * test's name (migration 048). That has been true since 2026-09-09.
 *
 * What was genuinely missing is the OTHER shape: a session running several tests collapses to one
 * row reading `PASSED 5/5`. Five tests ran, five were counted, and not one of their names existed
 * anywhere in this console — so "did the OTP scenario run last night?" had no answer for any suite
 * that shares a session across scenarios, which is most suites that did not start on LambdaTest.
 *
 * ONE REQUEST PER ROW A PERSON OPENS. See `state.runTests` for why this is not on the run payload.
 */
async function loadSessionTests(sessionId) {
  const held = state.runTests[sessionId];
  if (held?.loaded || held?.loading) return;
  state.runTests[sessionId] = { loading: true, loaded: false, items: [], error: null };
  try {
    const out = await api(`/v1/sessions/${encodeURIComponent(sessionId)}/results`);
    state.runTests[sessionId] = { loading: false, loaded: true, items: out.results || [], error: null };
  } catch (e) {
    /**
     * A FAILED FETCH IS `loaded` WITH AN ERROR, not left unloaded. An unloaded row re-fetches on
     * every render, so a session whose results genuinely cannot be read would put this console into
     * a request loop against a 500 — which is the shape that turns one broken row into a broken
     * page. Pressing the row again is what retries.
     */
    state.runTests[sessionId] = { loading: false, loaded: true, items: [], error: e.message };
  }
  scheduleRender();
}

/** Fold or unfold one session's tests. Toggling closed keeps what was fetched — reopening a row is
 *  free, which is what makes comparing two sessions bearable. */
export function toggleSessionTests(sessionId) {
  const held = state.runTests[sessionId];
  if (held?.loaded && !held.error) {
    state.runTests[sessionId] = { ...held, open: !held.open };
    scheduleRender();
    return;
  }
  state.runTests[sessionId] = { ...(held || {}), open: true };
  void loadSessionTests(sessionId);
  scheduleRender();
}

/* ---------------------------------------------------------------------------- share a failure */

/**
 * Hand ONE failure to somebody with no account here (migration 051).
 *
 * THE THING A QA ENGINEER DOES THIRTY TIMES A WEEK. Every way of looking at a failure in this
 * console needs a session cookie for this org, so pasting one into a channel and asking "is this
 * you?" was not possible: the developer who broke it, the contractor on the integration and the
 * person in the incident channel each needed an account on the farm first. What happened instead
 * was a screenshot of a screenshot, with the stack retyped and the step trace lost.
 *
 * ITS OWN DIALOG RATHER THAN `formDialog`, because this one does not submit and close: it is a
 * small screen with two states — a link that does not exist yet, and the list of links that do —
 * and both have to be visible at once. A person about to create a fourth link needs to see the
 * three already circulating, which is the entire argument for `views` and `Revoke` being on this
 * surface and not on a settings page nobody opens.
 */
/**
 * The longest a share may last. MUST equal `MAX_SHARE_DAYS` in `src/shares.ts` — the API refuses
 * anything longer, and `console-screens.test.ts` reads that file to hold the two together.
 */
export const SHARE_MAX_DAYS = 30;

/**
 * SHARE A FAILURE (ADR-0036, as amended by ADR-0040).
 *
 * THE LINK CARRIES THE RECORDING AND THE LOGCAT BY DEFAULT — the product owner's choice, and the
 * reason both boxes say what they widen. The recording covers the whole session, not only this test;
 * the log is the one artifact nobody curated, and apps print tokens into it. Unticking is one click,
 * and the sentence at the top changes as you do, so what is sent is always what is described.
 *
 * NOTHING IS MINTED UNTIL "CREATE LINK". A dialog that made a credential on open would leave a live
 * link behind every accidental press of Share.
 */
export function shareDialog(result, opts = {}) {
  const d = $('dialog');
  d.dataset.kind = 'share';
  // Per-dialog, deliberately not in `state`: nothing outside this dialog reads it, and a token in
  // module state would outlive the dialog that showed it.
  const view = {
    loading: true, shares: [], made: null, error: null, busy: false,
    recording: true, logcat: true, week: false,
  };

  /**
   * What the page behind the link shows, said for THIS result. It was always "the failure message,
   * the step that broke" — including on an AI run that had passed (found on the farm 2026-09-26).
   */
  const subject = opts.ai
    ? 'the task, the verdict and the screen at every step (typed text is hidden)'
    : result.status === 'passed'
      ? 'the result and its screenshot'
      // The default: every other caller hands this a FAILURE row, which need not carry a status.
      : 'the failure message, the step that broke and the screenshot';
  const carries = (v) => [
    subject,
    v.recording ? 'the recording' : null,
    v.logcat ? 'the full device log' : null,
  ].filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1');

  const load = async () => {
    try {
      view.shares = (await api(`/v1/results/${encodeURIComponent(result.id)}/shares`)).shares || [];
      view.error = null;
    } catch (e) {
      view.error = e.message;
    }
    view.loading = false;
    draw();
  };

  const create = async () => {
    view.busy = true; draw();
    try {
      view.made = await api(`/v1/results/${encodeURIComponent(result.id)}/shares`, {
        method: 'POST',
        body: {
          expiresInDays: view.week ? 7 : SHARE_MAX_DAYS,
          includeRecording: view.recording,
          includeLogcat: view.logcat,
        },
      });
      view.made.carried = { recording: view.recording, logcat: view.logcat };
      view.error = null;
      await load();
    } catch (e) {
      view.error = e.message;
      view.busy = false;
      draw();
    }
    view.busy = false;
  };

  const revoke = async (prefix) => {
    try {
      await api(`/v1/shares/${encodeURIComponent(prefix)}`, { method: 'DELETE' });
      // A link the person just withdrew must not still be on screen as live — and if it was the one
      // shown above, the copyable URL goes with it rather than staying copyable.
      if (view.made && view.made.token.startsWith(prefix)) view.made = null;
      toast('Link withdrawn', 'Anyone holding it now sees an expired page.', 'ok');
      await load();
    } catch (e) {
      toast('Could not withdraw that link', e.message, 'bad');
    }
  };

  const linkFor = (made) => `${location.origin}${made.path}`;

  // Painted, not redrawn: rebuilding the dialog on a click would throw keyboard focus off the box.
  let lead = null;
  const leadText = () => `Anyone with the link sees ${carries(view)} — read-only, with no console login. `
    + 'The live device is never shared.';
  const toggle = (key) => (e) => {
    view[key] = e.target.checked;
    if (lead) lead.textContent = leadText();
  };

  const box = (key, label, hint) => h('label', { class: 'checkrow' },
    h('input', { type: 'checkbox', checked: view[key], onchange: toggle(key) }),
    h('span', { class: 'checkmark', 'aria-hidden': 'true' }),
    h('span', { class: 'stack none' },
      h('span', { class: 'secondary', text: label }),
      h('span', { class: 'caption', text: hint })),
  );

  const carriedBy = (x) => [x.includeRecording ? 'recording' : null, x.includeLogcat ? 'logcat' : null]
    .filter(Boolean).join(' + ');

  function draw() {
    const live = view.shares.filter((x) => x.active);
    lead = h('p', { class: 'help mt-xs', text: leadText() });

    fill(d,
      h('h2', { id: 'dialog-title', text: opts.ai ? 'Share this AI run' : result.status === 'passed' ? 'Share this result' : 'Share this failure' }),
      lead,

      view.made
        ? h('div', { class: 'mt-lg sharelink' },
            h('p', { class: 'micro', text: 'Read-only link' }),
            copyrow(linkFor(view.made), 'Copy'),
            h('p', { class: 'help mt-xs', text:
              `Carries ${carries(view.made.carried)}. Shown once — close this and it cannot be read `
              + 'again; make another and withdraw this one.' }),
          )
        : null,

      h('div', { class: 'stack tight mt-lg', role: 'group', 'aria-label': 'What the link carries' },
        box('recording', 'Include the recording', 'It covers the whole session, not only this test.'),
        box('logcat', 'Include the full logcat', 'Nobody has read it. Apps log tokens and deep links — look before you send.'),
        box('week', 'Expire in 7 days', `Otherwise the link lasts ${SHARE_MAX_DAYS} days, the longest one can. Either way you can withdraw it.`),
      ),

      h('div', { class: 'row tight mt-md' },
        btn(view.busy ? 'Creating…' : view.made ? 'Make another link' : 'Create link', 'primary', create, { disabled: view.busy }),
        view.made ? h('span', { class: 'caption', text: 'The boxes apply to the next link you make.' }) : null,
      ),

      view.error ? h('p', { class: 'bad-text help mt-md', text: view.error }) : null,

      // The links already out there. Absent entirely when there are none, rather than an empty
      // table: a heading over nothing reads as something failing to load.
      view.loading
        ? h('p', { class: 'caption mt-lg', text: 'Loading…' })
        : view.shares.length
          ? h('div', { class: 'mt-lg' },
              h('p', { class: 'micro', text:
                `${view.shares.length} link${view.shares.length === 1 ? '' : 's'} made for this `
                + `result, ${live.length} still live` }),
              h('div', { class: 'stack tight mt-xs' }, view.shares.map((x) => h('div', { class: 'row between fit' },
                // `fit` + `shrink` so a long author email narrows this column instead of wrapping
                // the Withdraw button under it — see `.row.between.fit` in console.css.
                h('div', { class: 'stack tight shrink' },
                  h('span', { class: 'row tight' },
                    // The PREFIX, which is all that is stored and all that is safe to render.
                    h('code', { class: 'mono', text: x.prefix }),
                    x.active ? pill('live', 'ok') : pill(x.revokedAt ? 'withdrawn' : 'expired', '', { dot: false })),
                  h('p', { class: 'caption', text: [
                    x.createdByEmail ? `made by ${x.createdByEmail}` : 'made by an API key',
                    carriedBy(x) ? `carries ${carriedBy(x)}` : 'no recording or log',
                    // "opened N times" is what makes withdrawing a decision rather than a guess.
                    x.views ? `opened ${x.views}×` : 'never opened',
                    x.active ? `until ${when(x.expiresAt)}` : null,
                  ].filter(Boolean).join(' · ') }),
                ),
                x.active
                  ? btn('Withdraw', 'tiny ghost', () => revoke(x.prefix),
                      { title: 'Stops the link working for everyone holding it' })
                  : null,
              ))),
            )
          : null,

      h('div', { class: 'row end mt-xl' }, btn('Close', 'ghost', closeOverlays)),
    );
  }

  draw();
  d.hidden = false;
  $('scrim').hidden = false;
  openedDialog();
  void load();
  d.querySelector('.btn.primary, .btn.ghost')?.focus();
}

function sessionFailureCard(sess, live) {
  if (live) return null;
  const mine = state.artifacts.sessionId === sess.id && state.artifacts.loaded;
  const failures = (mine && state.artifacts.failures) || [];
  if (!failures.length) return null;
  const video = (state.artifacts.items || []).find((a) => a.kind === 'video');

  /**
   * Honour `?watch=<resultId>` from the run screen, ONCE.
   *
   * Here rather than at route time because the seek needs two things that arrive later than the
   * route does: the artifacts fetch (for the anchor) and the `<video>` element itself. This card is
   * rendered from the same state, so by the time it can draw a Watch button the player can take a
   * seek. Guarded by `honoured` so a re-render — of which there are many on this screen — does not
   * yank a person back to the failure every few seconds after they have scrubbed somewhere else.
   */
  const wanted = state.route?.intent?.watch;
  if (wanted && state.watchHonoured !== wanted) {
    const target = failures.find((f) => f.id === wanted) || failures[0];
    const at = failureOffsetSeconds(video, target);
    if (at !== null) {
      state.watchHonoured = wanted;
      setTimeout(() => watchFailureAt(at), 250);
    }
  }

  return card(`Failed (${failures.length})`, { class: 'mb-gap' },
    h('div', { class: 'stack' }, failures.map((f) => {
      const at = failureOffsetSeconds(video, f);
      return h('div', { class: 'stack tight' },
        h('p', { class: 'row tight' },
          pill('failed', 'bad'),
          h('strong', { text: f.name || 'unnamed test' }),
          // The suite's own classification, where it sent one. Absent is NOT "the product's fault".
          f.failureClass ? failureTag(f.failureClass, f.failureReason) : null,
        ),
        f.failure
          ? h('pre', { class: 'failtext', text: f.failure })
          : h('p', { class: 'caption', text: 'No message was reported with this failure.' }),
        /**
         * THE SHARE CONTROL SITS WITH THE FAILURE, not in a menu — it is the thing a person reaches
         * for the moment they have read the message, and a share button anywhere else is a share
         * button nobody finds. Always rendered, unlike `Watch`, which needs a recording with a
         * readable anchor: sharing depends on nothing but the result existing.
         */
        aiExplainBlock(f.sessionId || state.detail?.id),
        h('p', { class: 'row tight' },
          btn('Share', 'tiny', () => shareDialog(f),
            { title: 'A link that shows this one failure to somebody with no account here' }),
          at === null
            ? null
            : btn(`Watch at ${clockText(at)}`, 'tiny', () => watchFailureAt(at),
                { title: 'Jumps the recording to just before this failure' }),
          h('span', { class: 'caption', text: `reported ${when(f.reportedAt)}` }),
        ),
      );
    })),
  );
}

/**
 * EVERYTHING THIS SESSION REPORTED, by name — not only what failed.
 *
 * THE HALF OF THE GAP THE RUN SCREEN COULD NOT CLOSE. A session running several tests shows one
 * count on the run screen, which `sessionTestsCell` names in its row; but a person who has already
 * navigated INTO the session arrives at a page that names its failures and nothing else. Eight
 * passing tests were counted on the previous screen and named on neither.
 *
 * SEPARATE FROM THE FAILED CARD ABOVE, rather than merged into one list. The Failed card exists
 * because somebody arrived here from a red row and needs the message and the stack immediately;
 * folding it into a list of forty would bury the one thing they came for. This card answers the
 * other question — "what did this session actually run?" — and it is the one that gets scanned.
 *
 * FOLDED BY DEFAULT PAST A HANDFUL, because a suite reporting forty tests would otherwise push the
 * evidence, the log and the steps below the fold on every visit to look at any of them.
 */
const TESTS_SHOWN = 8;

function sessionTestsCard(sess, live) {
  if (live) return null;
  const mine = state.artifacts.sessionId === sess.id && state.artifacts.loaded;
  const results = (mine && state.artifacts.results) || [];
  /**
   * ONE TEST AND IT ALREADY HAS A CARD: a single result is the one-test-per-session shape, where
   * the session's own name IS the test (migration 048) and the Failed card or the page head has
   * already said it. A card repeating it is a row of furniture.
   */
  if (results.length < 2) return null;

  const failed = results.filter((r) => r.status === 'failed').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const expanded = state.testsExpanded === sess.id;
  const shown = expanded ? results : results.slice(0, TESTS_SHOWN);

  return card('Tests', { class: 'mb-gap',
    aside: h('span', { class: 'caption', text:
      `${results.length} reported`
      + (failed ? `, ${failed} failed` : '')
      + (skipped ? `, ${skipped} skipped` : '') }),
  },
    h('div', { class: 'tablewrap' }, h('table', { class: 'table testrows' },
      h('tbody', null, shown.map((r) => h('tr', { class: r.status === 'failed' ? 'failed' : null },
        h('td', null, pill(r.status, r.status === 'failed' ? 'bad' : r.status === 'skipped' ? 'warn' : 'ok')),
        h('td', null,
          h('span', { class: 'fleet-name', text: r.name || 'unnamed test' }),
          r.failure ? h('p', { class: 'caption failline', text: r.failure.split('\n')[0] }) : null),
        h('td', { class: 'caption tnum right',
          text: testLength(r.durationMs) }),
        h('td', { class: 'right' },
          r.status === 'failed' ? btn('Share', 'tiny ghost', () => shareDialog(r)) : null),
      )))),
    ),
    results.length > TESTS_SHOWN
      // The real total in the label, always. A "show more" that does not say how many more is a
      // control a person has to press to find out whether they wanted to.
      ? h('p', { class: 'row tight mt-md' }, btn(
          expanded ? 'Show fewer' : `Show all ${results.length}`,
          'tiny ghost',
          () => { state.testsExpanded = expanded ? null : sess.id; render(); }))
      : null,
    h('p', { class: 'caption mt-md', text:
      'What the SUITE reported. MFARM cannot observe an assertion \u2014 a test that ran and never '
      + 'reported is not here, and is not counted as passing.' }),
  );
}

function videoPlayer(video, failures) {
  const el = h('video', {
    // Addressed by id so a card ABOVE this one can seek it — see `watchFailureAt`.
    id: 'evidence-video',
    class: 'evidence-video',
    src: `/v1/artifacts/${video.id}/blob`,
    controls: 'controls',
    preload: 'metadata',
    playsinline: 'playsinline',
  });

  /** Failures we can actually point at: we need both ends of the subtraction. */
  const seekable = failures.filter((f) => failureOffsetSeconds(video, f) !== null);

  /**
   * WHAT THE RECORDING CONTAINS, not what it costs to keep.
   *
   * The artifact row below already carries bytes and an expiry date. Neither answers the question a
   * person actually has — *is this long enough to hold the thing I am looking for?* — and the
   * duration is not in the artifact row because nothing measures it server-side: the browser reads
   * it off the container header, which is exactly what `preload="metadata"` and the blob route's
   * range support are for.
   */
  const meta = h('span', { class: 'caption', text: 'reading the recording…' });
  el.addEventListener('loadedmetadata', () => {
    meta.textContent = Number.isFinite(el.duration)
      ? `${clockText(el.duration)} of the session`
      : 'duration unavailable — the recording may not have stopped cleanly';
  });
  el.addEventListener('error', () => { meta.textContent = 'this recording could not be played'; });

  return h('div', { class: 'stack tight mb-sm' },
    el,
    meta,
    // SAID OUT LOUD when the recording did not finish cleanly. A partial file plays, has no
    // duration and no cues, and is often the most useful artifact a crashed session produced — but
    // it must never be presented as the complete record of an execution.
    video.context && video.context.partial
      ? h('p', { class: 'caption warn', text: 'This recording did not stop cleanly — it is what was on disk when the device or the worker went away, so it may end early.' })
      : null,
    seekable.length
      ? h('div', { class: 'row tight wrap' },
          h('span', { class: 'caption', text: seekable.length === 1 ? 'Jump to:' : 'Jump to a failure:' }),
          seekable.map((f) => {
            const at = failureOffsetSeconds(video, f);
            return btn(`${f.name || 'failure'} · ${clockText(at)}`, 'tiny',
              () => watchFailureAt(at),
              { title: `${f.name || 'This test'} was reported at ${when(f.reportedAt)}` });
          }),
        )
      : failures.length
        // A recording with no anchor is still watchable; it just cannot be pointed at. Saying which
        // of the two is missing beats a button that silently does nothing.
        ? h('p', { class: 'caption', text: 'This recording carries no start time, so failures cannot be located in it.' })
        : null,
  );
}

/**
 * Deleting evidence, and saying exactly what goes.
 *
 * `confirmDialog`'s `removes`/`keeps` pair is the right shape for this and already carries the
 * house style: name what disappears, then name what survives. The second half matters more here
 * than anywhere else in the console — somebody deleting a 40 MB recording wants to know they are
 * not also deleting the record that the test failed.
 */
function askDeleteArtifact(sess, artifact) {
  confirmDialog({
    title: `Delete this ${artifact.kind}?`,
    lead: `${bytes(artifact.sizeBytes)}, captured for this session.`,
    removes: [`the ${artifact.kind} itself, from the farm's disk`],
    keeps: 'The session, its steps and any reported failures stay exactly as they are.',
    confirm: 'Delete',
    onConfirm: async () => {
      try {
        await api(`/v1/artifacts/${encodeURIComponent(artifact.id)}`, { method: 'DELETE' });
        toast('Deleted', `The ${artifact.kind} is gone.`, 'ok');
        // Forces the card to re-fetch rather than patching the array by hand: the server is the one
        // that knows what survived, and a list edited locally drifts from it the first time a
        // delete half-succeeds.
        state.artifacts = { sessionId: null, items: [], failures: [], results: [], loaded: false };
        scheduleRender();
      } catch (e) { toast('Could not delete', e.message, 'bad'); }
    },
  });
}

function askDeleteEvidence(sess, count) {
  confirmDialog({
    title: 'Delete all evidence for this session?',
    lead: `${count} item${count === 1 ? '' : 's'} — the log, any screenshots and the recording.`,
    removes: ['every captured file for this session'],
    keeps: 'The session, its steps and any reported failures stay. Only the files go.',
    confirm: 'Delete evidence',
    onConfirm: async () => {
      try {
        const r = await api(`/v1/sessions/${encodeURIComponent(sess.id)}/artifacts`, { method: 'DELETE' });
        toast('Deleted', `${r.deleted} file${r.deleted === 1 ? '' : 's'} removed.`, 'ok');
        state.artifacts = { sessionId: null, items: [], failures: [], results: [], loaded: false };
        scheduleRender();
      } catch (e) { toast('Could not delete', e.message, 'bad'); }
    },
  });
}

/**
 * Deleting the session RECORD — heavier, and deliberately worded to say so.
 *
 * The word "release" is already taken on this screen and means the opposite thing (hand the device
 * back, keep the record), so this dialog never uses it. What actually goes is listed rather than
 * summarised, because "delete the session" is read by most people as "tidy up a row".
 */
function askPurgeSession(sess) {
  confirmDialog({
    title: 'Delete this session from the record?',
    lead: 'It disappears from Runs and from this org\u2019s history. This cannot be undone.',
    removes: [
      'the session row, and its place in the run it belonged to',
      'its steps, its reported results and its evidence',
    ],
    keeps: 'Usage and billing for this session are kept — they are what you were charged for.',
    confirm: 'Delete the session',
    onConfirm: async () => {
      try {
        await api(`/v1/sessions/${encodeURIComponent(sess.id)}/record`, { method: 'DELETE' });
        toast('Deleted', 'The session is gone from the record.', 'ok');
        go('#/runs');
      } catch (e) { toast('Could not delete', e.message, 'bad'); }
    },
  });
}

function evidenceCard(sess, live) {
  const id = sess.id;
  if (state.artifacts.sessionId !== id || !state.artifacts.loaded) {
    void loadArtifacts(id).then(scheduleRender);
  }
  const mine = state.artifacts.sessionId === id;
  const loaded = mine && state.artifacts.loaded;
  const arts = mine ? state.artifacts.items : [];

  const video = arts.find((a) => a.kind === 'video');

  return card('Evidence', {
    aside: h('span', { class: 'row tight' },
      h('span', { class: 'caption', text: loaded ? `${arts.length} item${arts.length === 1 ? '' : 's'}` : 'loading…' }),
      // Only where there is something to delete, and never while the device is still working: a
      // session that is running is still producing the thing this would remove.
      loaded && arts.length && !live
        ? btn('Delete all', 'tiny ghost', () => askDeleteEvidence(sess, arts.length))
        : null,
    ),
  },
    // `|| []` because the screen smoke test seeds `state.artifacts` directly and predates this
    // field. A missing list must render a player with no jump buttons, never throw and take the
    // whole session screen with it.
    video ? videoPlayer(video, (mine && state.artifacts.failures) || []) : null,
    !loaded
      ? h('p', { class: 'caption', text: 'Loading…' })
      : arts.length
        ? h('div', { class: 'stack tight' }, arts.map((a) => h('div', { class: 'row between' },
            h('div', { class: 'stack tight' },
              h('span', { class: 'row tight' },
                pill(a.kind === 'har' ? 'network log' : a.kind, a.kind === 'screenshot' || a.kind === 'video' ? 'accent' : 'warn plain', { dot: false }),
                h('span', { class: 'caption', text: bytes(a.sizeBytes) }),
                // Taken on purpose in the cockpit, and kept (#336).
                a.context?.source === 'console' ? h('span', { class: 'caption', text: 'taken in the console' }) : null),
              h('p', { class: 'caption', text: `kept until ${when(a.expiresAt)}` }),
              a.kind === 'har' ? harSummary(a) : null,
            ),
            h('span', { class: 'row tight' },
              // A plain link rather than a fetch: the blob route streams and sets its own
              // content-disposition, so the browser renders a PNG and a log correctly without this
              // file learning the difference between them.
              h('a', {
                class: 'btn tiny', href: `/v1/artifacts/${a.id}/blob`,
                target: '_blank', rel: 'noopener', text: 'Open',
              }),
              btn('Delete', 'tiny ghost', () => askDeleteArtifact(sess, a),
                { title: 'Removes this file from the farm' }),
            ),
          )))
        : h('p', { class: 'caption' }, live
            ? 'The log and a final screenshot are collected when this device is released and reset.'
            : evidenceSettling(sess)
              ? 'Capturing the log and a final screenshot as the device is released…'
              : 'Nothing was captured — either the worker could not reach the device, or these have passed their retention window.'),
    /**
     * WHERE THE EXPIRY DATES COME FROM, said next to them.
     *
     * Every row already shows "kept until <date>" and nothing said who decided it. A person seeing
     * a recording expire in three days had no way to know that was their org's setting rather than
     * a property of the product — so the one sentence that turns a mystery into a control.
     */
    loaded && arts.length && !live
      ? h('p', { class: 'caption mt-sm row tight' },
          h('span', { text: 'Expiry dates come from this org\u2019s evidence retention.' }),
          btn('Change it', 'tiny ghost', () => go('#/settings')),
        )
      : null,
  );
}

/**
 * A NETWORK LOG, READ IN PLACE (ADR-0079): method, status and URL per request, and why a request
 * has none (a pinned app refusing the capture CA). The file itself is HAR 1.2, so Open downloads
 * it for any HAR viewer; credentials were redacted on the device host before it was uploaded.
 */
function harSummary(a) {
  const v = state.harView;
  const open = v.id === a.id;
  const toggle = btn(open ? 'Hide requests' : 'Show requests', 'tiny ghost', () => {
    if (open) { Object.assign(state.harView, { id: null, entries: null, error: null }); render(); return; }
    Object.assign(state.harView, { id: a.id, entries: null, error: null });
    render();
    fetch(`/v1/artifacts/${encodeURIComponent(a.id)}/blob`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Request failed (${r.status})`))))
      .then((har) => { if (state.harView.id === a.id) state.harView.entries = har?.log?.entries || []; })
      .catch((e) => { if (state.harView.id === a.id) state.harView.error = e.message; })
      .finally(() => render());
  });
  if (!open) return h('div', { class: 'row tight' }, toggle);
  const rows = v.entries || [];
  return h('div', { class: 'stack tight' }, toggle,
    v.error ? h('p', { class: 'caption', text: `Could not read it: ${v.error}` })
      : !v.entries ? h('p', { class: 'caption', text: 'Loading…' })
        : !rows.length ? h('p', { class: 'caption', text: 'No request went through the capture proxy.' })
          : h('div', { class: 'tablewrap' }, h('table', { class: 'table narrow' },
              h('thead', null, h('tr', null, ['Method', 'Status', 'URL'].map((t) => h('th', { text: t })))),
              h('tbody', null, rows.slice(0, 200).map((e) => h('tr', null,
                h('td', { class: 'mono', text: e.request?.method || '' }),
                h('td', { class: 'mono', text: e._error ? 'refused' : String(e.response?.status ?? '') , title: e._error || null }),
                h('td', { class: 'mono', text: e.request?.url || '' }),
              ))))),
    rows.length > 200 ? h('p', { class: 'caption', text: `First 200 of ${rows.length}. Open the file for all of them.` }) : null,
    h('p', { class: 'caption', text: 'Credentials were redacted before upload. A request marked refused is an app that pins its certificates.' }),
  );
}

function screenCockpit(id) {
  const sess = state.detail?.id === id ? state.detail : state.sessions.find((s) => s.id === id);
  if (!sess || sess.missing) {
    return [
      // The same crumb the found path uses. Two branches of one screen disagreeing about where
      // they live is a small thing that reads as the console not knowing where it is.
      pageHead(sessionCrumbs(state.route.id), 'Session', null),
      card(null, {}, empty('That session is not visible to this org.',
        'An id that belongs to another org answers exactly like one that never existed — that is the disclosure boundary, not a bug.')),
    ];
  }

  const live = LIVE_SESSION_STATES.has(sess.state) && sess.deviceId;
  // Opening the viewer from the render is safe because `ensureLive` is idempotent, and it is the
  // only place that has both the session detail and the knowledge that the cockpit is on screen.
  // Arriving from the bring-up screen finds a connection already open and reuses it.
  if (live) ensureLive(sess);
  // ENDED, AND STILL CONNECTED (D69): the cockpit used to open a session's connection and never
  // close it when the session ended under it, so a released phone went on streaming into this tab.
  // The agent now closes it from its end; this is the same rule from ours, for any host that does not.
  else if (state.live?.sessionId === sess.id) closeLive();
  const st = SESSION_STATE[sess.state] || { label: sess.state, tone: '' };
  const device = deviceById(sess.deviceId);
  const app = installedOn(sess.id);
  const acts = actionsFor(sess.id);

  /**
   * A WORKSPACE, NOT A PAGE (ADR-0041).
   *
   * This screen used to stack the stage, then logcat a full scroll below it, then actions and
   * evidence, beside a rail of six cards — so reading a log line scrolled the phone out of sight,
   * and the phone is what the line is about. Now the device holds the left panel and never moves,
   * and one dock on the right swaps between everything else. Nothing outside the panels scrolls.
   */
  return h('div', { class: 'ws' },
    cockpitHeader(sess, live, device, st),
    h('div', { class: 'ws-grid' },
      h('section', { class: 'ws-device', 'aria-label': 'Device' },
        queuedNote(sess),
        state.acceptedHandover === sess.id ? null : handoverNotice(sess),
        stagePanel(sess, live),
        endedSummary(sess, live),
        appStrip(sess, live, device, app),
      ),
      cockpitDock(sess, live, device, acts),
    ),
  );
}

/**
 * The AI run whose "Recording & log" opened this session — only when that IS how the person got
 * here. Deliberately not "whichever run the console last loaded": what a page offers must not
 * depend on the browsing that happened to come before it.
 */
function aiRunOfSession(sessionId) {
  const from = state.ai?.cameFrom;
  return from && from.sessionId === sessionId ? { id: from.runId, prompt: from.prompt } : null;
}

/**
 * Where a session page says it lives. Reached from an AI run it lives under that run — it used to
 * say "Fleet / Session" and light up Fleet, and the only way back to the run was the browser's.
 */
function sessionCrumbs(sessionId) {
  const run = aiRunOfSession(sessionId);
  return run
    ? [{ label: 'AI testing', to: '#/ai' }, { label: 'AI run', to: `#/ai/${run.id}` }, { label: 'Session' }]
    : [{ label: 'Fleet', to: '#/fleet' }, { label: 'Session' }];
}

/**
 * THE DEVICE IS THE TITLE, not the session's uuid — document 04 S1. The uuid moves one line down
 * into the identity strip beside the OS and the geometry, which is where a support message or a log
 * line needs it anyway. Geometry is the DEVICE'S OWN REPORT via `geometryText` (ADR-0016).
 *
 * LEASE AND STREAM HEALTH ARE FACTS HERE, NOT CARDS. The vitals card and the lease block were two
 * of the rail's six; each answered one glanceable question with a panel.
 */
function cockpitHeader(sess, live, device, st) {
  const failures = (state.artifacts.sessionId === sess.id && state.artifacts.failures) || [];
  const crumbs = sessionCrumbs(sess.id);
  const aiRun = aiRunOfSession(sess.id);
  return h('header', { class: 'ws-head' },
    h('div', { class: 'ws-title' },
      aiRun ? h('p', { class: 'backrow' },
        btn('\u2190 Back to the AI run', 'ghost tiny', () => go(`#/ai/${aiRun.id}`), { title: aiRun.prompt })) : null,
      h('p', { class: 'crumb' }, crumbs.map((c, i) => [
        i ? ' / ' : null,
        c.to ? h('button', { type: 'button', text: c.label, onclick: () => go(c.to) }) : c.label,
      ])),
      h('div', { class: 'ws-titleline' },
        h('h1', { class: 'ws-h1', text: device ? deviceName(device) : (sess.device || `Session ${short(sess.id)}`) }),
        pill(st.label, st.tone, { live: sess.state === 'ACTIVE' }),
        // Only while there is a stream to measure. Painted by `paintVitals`, never re-rendered.
        live && state.liveState === 'streaming'
          ? h('span', { class: 'ws-stream', id: 'ws-stream', title: 'Frame rate, round trip and path — measured from the media stream', text: streamText() })
          : null,
      ),
      h('p', { class: 'ws-ident', text: [
        short(sess.id),
        device ? `${device.platform} ${device.osVersion}` : null,
        device ? geometryText(device) : null,
        sess.region,
      ].filter(Boolean).join(' · ') }),
      // What the phone was set to (ADR-0064 §5): a persona's session reads differently, and the
      // reader of a 200%-font screenshot should not have to guess why the text is huge.
      sess.deviceSettingsText ? h('p', { class: 'caption', text: `Set up as: ${sess.deviceSettingsText}` }) : null,
      sess.endReason ? h('p', { class: 'caption', text: `Ended: ${sess.endReason}` }) : null,
    ),
    // No Extend beside the lease: there is no endpoint that moves `expires_at`, and a button that
    // silently does nothing is worse than its absence.
    live && sess.expiresAt
      ? h('div', { class: 'ws-lease', title: `The device is released at ${when(sess.expiresAt)}` },
          h('span', { class: 'micro', text: 'Lease' }),
          ticker('until', sess.expiresAt, { cls: 'ws-lease-v' }))
      : live
        ? ticker('since', sess.startedAt || sess.createdAt, { prefix: 'running ', cls: 'caption' })
        // "ran 20 minutes", not "ran 20:00" — a duration beside a clock reads as a time of day.
        : h('span', { class: 'caption', text: `ran ${lengthInWords(sess.startedAt || sess.createdAt, sess.endedAt)}` }),
    // Share only where there is a failure behind it. The link is scoped to one test result, and a
    // live session has not reported one yet.
    failures.length
      ? btn('Share', '', () => shareDialog(failures[0]), { title: failures.length > 1
          ? `Shares the first of ${failures.length} failures. Each has its own Share on the Steps tab.`
          : 'A read-only link to this failure, for somebody with no account here' })
      : null,
    live ? btn('Release', 'danger', () => askRelease(sess), { kbd: 'R' }) : null,
  );
}

/**
 * What is on the device, under it. Session-only, which is the one fact about an install people get
 * wrong — releasing restores the clean snapshot and the build goes with it.
 */
function appStrip(sess, live, device, app) {
  if (!live) return null;
  const canInstall = (device?.capabilities || []).includes('app-install');
  return h('div', { class: 'ws-appstrip' },
    app
      ? h('code', { class: 'ws-appchip', text: `${app.packageName}${app.versionName ? `@${app.versionName}` : ''}` })
      : h('span', { class: 'secondary', text: 'No build installed' }),
    h('span', { class: 'caption', text: app ? 'installed for this session only' : 'install one from the Actions tab' }),
    h('span', { class: 'spacer' }),
    // Typing needs the stream's input channel, so it is offered exactly when that exists.
    state.liveState === 'streaming'
      ? btn('Type on device', '', () => {
          setDockTab('actions');
          setTimeout(() => document.querySelector('.ws-panel-actions input[name="txt"]')?.focus(), 0);
        })
      : null,
    app && canInstall ? btn('Relaunch', 'primary', () => runAction(app, 'launch')) : null,
  );
}

/**
 * The dock's tabs for THIS device. Inspector only where the device declares ui-hierarchy — a tab
 * that can never fill is the same lie as a button for a capability the device lacks.
 */
const DOCK_TABS = [
  { key: 'logs', label: 'Logs', kbd: 'L' },
  { key: 'steps', label: 'Steps', kbd: 'S' },
  { key: 'actions', label: 'Actions' },
  { key: 'evidence', label: 'Evidence', kbd: 'E' },
  { key: 'inspector', label: 'Inspector', kbd: 'I', requires: 'ui-hierarchy' },
  { key: 'connect', label: 'Connect' },
];

export function dockTabs(device) {
  const caps = device?.capabilities || [];
  return DOCK_TABS.filter((t) => !t.requires || caps.includes(t.requires));
}

/**
 * Bring a tab to the front.
 *
 * THE INSPECTOR IS THE TAB, not a mode beside it. While it is open, taps select rather than reach
 * the app — so opening it turns inspecting on and leaving it turns inspecting off. A mode that
 * outlived its panel would swallow taps on a device whose screen shows no reason why.
 */
export function setDockTab(key) {
  if (state.dock === key) return;
  const leaving = state.dock;
  state.dock = key;
  if (key === 'inspector' && !state.inspect.on && state.live) void toggleInspect();
  else if (leaving === 'inspector' && state.inspect.on) void toggleInspect();
  else render();
}

function cockpitDock(sess, live, device, acts) {
  const caps = device?.capabilities || [];
  const tabs = dockTabs(device);
  if (!tabs.some((t) => t.key === state.dock)) state.dock = 'logs';

  // Arrived on the Inspector (by `I`, or a remembered tab) before the stream was up: start it now.
  if (state.dock === 'inspector' && live && state.live
    && (state.liveState === 'streaming' || (stillMode(caps) && ATTACHED.has(state.liveState)))
    && !state.inspect.on && !state.inspect.loading) {
    setTimeout(() => { if (state.dock === 'inspector' && !state.inspect.on) void toggleInspect(); }, 0);
  }

  const cmds = state.commands.sessionId === sess.id && state.commands.loaded ? state.commands.items : null;
  const arts = state.artifacts.sessionId === sess.id && state.artifacts.loaded ? state.artifacts.items : null;
  // A count only where one is known. "0" for a list that has not loaded is a claim about the session.
  const count = {
    logs: live ? visibleLog().length : null,
    steps: cmds ? cmds.length : null,
    actions: acts.length,
    // The captures in this tab count too: the badge read 0 over a panel showing one (#336).
    evidence: arts || state.shots.length ? (arts?.length || 0) + state.shots.length : null,
  };

  /**
   * EVERY PANEL IS BUILT, AND THE OTHERS ARE HIDDEN — not built on demand.
   *
   * The recording is a <video> on the Evidence panel, and "Watch at 1:23" on the Steps panel seeks
   * it; the log pane is painted into a node that has to exist for lines to land in it while you are
   * reading Steps. Building only the front panel would drop both on every tab change.
   */
  const body = {
    logs: () => (live ? logcatDock(sess, live) : capturedLogCard(sess)),
    steps: () => [sessionFailureCard(sess, live), sessionTestsCard(sess, live), stepsCard(sess)],
    actions: () => [toolsCard(sess, live), conditionsCard(sess, live, caps), actionsCard(sess, acts)],
    evidence: () => [evidenceCard(sess, live), capturesCard()],
    inspector: () => inspectorCard(caps) || inspectorIdle(live, caps),
    connect: () => [connectCard(sess), vitalsCard()],
  };

  const onKey = (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = tabs.findIndex((t) => t.key === state.dock);
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    e.preventDefault();
    setDockTab(next.key);
    document.getElementById(`dock-tab-${next.key}`)?.focus();
  };

  return h('section', { class: 'ws-dock', 'aria-label': 'Session panels' },
    h('div', { class: 'ws-tabs', role: 'tablist', 'aria-label': 'Session panels', onkeydown: onKey },
      tabs.map((t) => {
        const on = t.key === state.dock;
        return h('button', {
          type: 'button', role: 'tab', id: `dock-tab-${t.key}`,
          class: `ws-tab${on ? ' is-on' : ''}`,
          'aria-selected': on ? 'true' : 'false',
          'aria-controls': `dock-panel-${t.key}`,
          tabindex: on ? '0' : '-1',
          title: t.kbd ? `${t.label} (${t.kbd})` : null,
          onclick: () => setDockTab(t.key),
        },
          t.label,
          count[t.key] === null || count[t.key] === undefined ? null
            : h('span', { class: 'ws-count tnum', id: t.key === 'logs' ? 'dock-logcount' : null, text: String(count[t.key]) }),
        );
      })),
    tabs.map((t) => h('div', {
      class: `ws-panel ws-panel-${t.key}`,
      role: 'tabpanel', id: `dock-panel-${t.key}`, 'aria-labelledby': `dock-tab-${t.key}`,
      hidden: t.key !== state.dock,
    }, body[t.key]())),
  );
}

/** The Inspector tab before there is anything to inspect. */
function inspectorIdle(live, caps = []) {
  return h('div', { class: 'ws-note' },
    h('p', { class: 'help', text: !live
      ? 'This session has ended. Inspecting reads the screen of a device you are holding.'
      : state.liveState === 'streaming' || (stillMode(caps) && ATTACHED.has(state.liveState))
        ? 'Tap anything on the device and MFARM hands you a selector you can paste into your test. Taps select while this tab is open — nothing reaches the app.'
        : 'Inspecting reads the live screen, so it starts once the live view is connected.' }),
  );
}

/**
 * WHAT THE DEVICE BELIEVES ABOUT ITS WORLD, set mid-session (ADR-0077): a location today. Every one
 * is a `settings` action the worker undoes at release, so the card says so rather than offering a
 * "clear" button that would suggest a forgotten one outlives the session.
 */
function conditionsCard(sess, live, caps) {
  if (!live || sess.state === 'QUEUED') return null;
  const f = state.conditions;
  if (f.sessionId !== sess.id) Object.assign(f, { sessionId: sess.id, lat: '', lng: '', busy: false, network: '3g', netBusy: false });
  const field = (key, label, placeholder) => h('label', { class: 'stack tight' },
    h('span', { class: 'caption', text: label }),
    h('input', {
      class: 'field', inputmode: 'decimal', placeholder, value: f[key], 'aria-label': label,
      oninput: (e) => { f[key] = e.target.value; },
    }));
  return card('Device conditions', {},
    caps.includes('location')
      ? [
          h('div', { class: 'row tight' },
            field('lat', 'Latitude', '51.5072'), field('lng', 'Longitude', '-0.1276'),
            btn(f.busy ? 'Setting…' : 'Set location', 'primary', () => void setLocationFromCard(sess),
              { disabled: f.busy })),
          h('p', { class: 'caption mt-sm', text: caps.includes('device-settings')
            ? 'Sent to the device’s GPS on the host, so every app sees it. Put back to the default when the session ends.'
            : 'A mock location: an app that checks for one can tell. Removed when the session ends.' }),
        ]
      : h('p', { class: 'help', text: 'This device does not declare the location capability, so it cannot be moved.' }),
    // ADR-0078: shaped on the host, so the app sees a slow network and adb, Appium and this live
    // view do not. Only a virtual device whose host can run `tc` declares it.
    caps.includes('network-shaping')
      ? [
          h('div', { class: 'row tight mt-md' },
            h('label', { class: 'stack tight' },
              h('span', { class: 'caption', text: 'Network' }),
              h('select', {
                class: 'field', 'aria-label': 'Network', onchange: (e) => { f.network = e.target.value; },
              }, NETWORK_CHOICES.map(([value, label]) => h('option', { value, selected: f.network === value, text: label })))),
            btn(f.netBusy ? 'Applying…' : 'Apply network', 'primary', () => void setNetworkFromCard(sess), { disabled: f.netBusy })),
          h('p', { class: 'caption mt-sm', text: 'Shapes only the app’s traffic: this live view, adb and WebDriver are not slowed. Removed when the session ends.' }),
        ]
      : h('p', { class: 'help mt-sm', text: 'This device’s host cannot shape its network, so throttling is not offered.' }),
    // ADR-0079: on until the session ends, when the HAR is kept with the evidence.
    caps.includes('network-capture')
      ? [
          h('div', { class: 'row tight mt-md' },
            btn(f.capBusy ? 'Starting…' : 'Record network (HAR)', 'ghost', () => void startCaptureFromCard(sess), { disabled: f.capBusy })),
          h('p', { class: 'caption mt-sm', text: 'Restarts the device’s apps, then records every HTTP(S) request until the session ends. Credentials are redacted; an app that pins its certificates will refuse the connection.' }),
        ]
      : null,
  );
}

async function startCaptureFromCard(sess) {
  const f = state.conditions;
  f.capBusy = true;
  render();
  try {
    await sendDeviceSettings(sess, { captureNetwork: true }, 'Network log');
  } finally {
    f.capBusy = false;
    render();
  }
}

/** The presets, in words a tester uses. The numbers behind them are the protocol's (NETWORK_PRESETS). */
const NETWORK_CHOICES = [
  ['none', 'Full speed (no shaping)'],
  ['4g', '4G — 12 Mbps, 60 ms'],
  ['3g', '3G — 1.6 Mbps, 150 ms'],
  ['2g', '2G — 250 kbps, 300 ms'],
  ['lossy', 'Lossy — 4 Mbps, 100 ms, 5% loss'],
  ['offline', 'Offline'],
];

async function setNetworkFromCard(sess) {
  const f = state.conditions;
  f.netBusy = true;
  render();
  try {
    await sendDeviceSettings(sess, { network: f.network }, 'Network');
  } finally {
    f.netBusy = false;
    render();
  }
}

async function setLocationFromCard(sess) {
  const f = state.conditions;
  const latitude = Number(f.lat), longitude = Number(f.lng);
  if (f.lat.trim() === '' || f.lng.trim() === '' || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    toast('Location not set', 'Give a latitude and a longitude as numbers, for example 51.5072 and -0.1276.', 'bad');
    return;
  }
  f.busy = true;
  render();
  try {
    await sendDeviceSettings(sess, { location: { latitude, longitude } }, 'Location');
  } finally {
    f.busy = false;
    render();
  }
}

/** One `settings` action, queued and watched to its outcome — the same shape as an install. */
async function sendDeviceSettings(sess, settings, label) {
  let action, message;
  try {
    ({ action, message } = await api(`/v1/sessions/${encodeURIComponent(sess.id)}/device-settings`, {
      method: 'POST', body: settings,
    }));
  } catch (err) {
    toast(`${label} refused`, err.message, 'bad');
    return;
  }
  const key = `action:${action.id}`;
  toast(`${label} queued`, message || 'Waiting for the device worker.', '', { key });
  const deadline = Date.now() + 120_000;
  while (action.state === 'PENDING' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try { action = (await api(`/v1/app-actions/${encodeURIComponent(action.id)}`)).action; } catch { break; }
  }
  if (action.state === 'DONE') toast(`${label} set`, 'Undone when the session ends.', 'ok', { key });
  else if (action.state === 'FAILED') toast(`${label} failed`, action.error || 'The worker reported no reason.', 'bad', { key });
  else toast(`${label} still queued`, 'The worker has not picked it up. It runs on the next heartbeat.', 'warn', { key });
  await refreshActions();
}

/** The farm's own errands on this session — never a statement about the test. */
function actionsCard(sess, acts) {
  return card('Actions on this session', { aside: h('span', { class: 'caption', text: `${acts.length} total` }) },
    acts.length
      ? h('div', { class: 'tablewrap' }, h('table', { class: 'table narrow' },
          h('thead', null, h('tr', null, ['What', 'Build', 'State', 'When'].map((t) => h('th', { text: t })))),
          h('tbody', null, acts.map((a) => {
            const meta = ACTION_STATE[a.state] || { label: a.state, tone: '' };
            return h('tr', null,
              h('td', { text: KIND_LABEL[a.kind] || a.kind }),
              h('td', { class: 'mono', text: appById(a.appId)?.packageName || short(a.appId) }),
              h('td', null,
                h('span', { class: 'row tight' }, h('span', { class: `dot ${meta.tone}` }), meta.label),
                // The worker's own words, rendered as TEXT. This string came off a device via
                // adb and is the most attacker-influenced value on the page.
                a.error ? h('p', { class: 'caption bad-text', text: a.error }) : null,
              ),
              h('td', { class: 'caption', text: `${ago(a.finishedAt || a.requestedAt)}` }),
            );
          })),
        ))
      // The install panel is ABOVE this card in the Actions tab, not beside it (#345), and an ended
      // session has no panel to point at. Not "nothing was installed" either: a suite's own
      // appium:app install goes through Appium and never reaches this list.
      : LIVE_SESSION_STATES.has(sess?.state)
        ? empty('Nothing has been sent to this device.', 'Install a build from the panel above.')
        : empty('Nothing was sent to this device from here.',
          'This session has ended. An app a WebDriver suite installed itself is not listed here.'),
    // Said out loud, because two amber rows on a red session still invite the wrong reading.
    acts.some((a) => a.state === 'FAILED')
      ? h('p', { class: 'caption mt-sm', text:
          'These are the farm\u2019s own errands — a capture, an install, a recording. One that '
          + 'did not run is never a statement about your test; the recording and the log below '
          + 'are what the session actually left behind.' })
      : null,
  );
}

/* ---------------------------------------------------------------------------- screen: apps */

/**
 * Upload with XMLHttpRequest rather than fetch, for one reason: fetch cannot report UPLOAD progress.
 *
 * An APK is tens to hundreds of megabytes and a farm is often on the other end of a slow link, so a
 * control that goes quiet for two minutes is indistinguishable from one that is broken. The
 * credential rules are repeated here explicitly because this is the one call site that does not go
 * through `api()`.
 */
function uploadApk(file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/v1/apps?filename=${encodeURIComponent(file.name)}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('content-type', 'application/vnd.android.package-archive');
    if (state.csrf) xhr.setRequestHeader('x-mfarm-csrf', state.csrf);

    xhr.upload.addEventListener('progress', (e) => {
      if (!e.lengthComputable || !state.upload) return;
      state.upload.pct = Math.round((e.loaded / e.total) * 100);
      // Written straight to the node rather than through render(): a re-render per progress event
      // would rebuild the page sixty times a second for a number that only moves a bar.
      const bar = $('upload-bar');
      if (bar) bar.style.width = `${state.upload.pct}%`;
      const stage = $('upload-stage');
      if (stage && state.upload.pct >= 100) {
        state.upload.stage = 'Processing on farm';
        stage.textContent = state.upload.stage;
      }
    });
    xhr.addEventListener('load', () => {
      const data = safeJson(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) resolve({ ...data, status: xhr.status });
      else reject(new Error(data?.error?.message || `Upload failed (${xhr.status})`));
    });
    xhr.addEventListener('error', () => reject(new Error('The upload did not reach the server.')));
    xhr.addEventListener('abort', () => reject(new Error('Upload cancelled.')));
    xhr.send(file);
  });
}

async function handleFile(file) {
  if (!file) return;
  state.upload = { name: file.name, pct: 0, stage: 'Uploading', error: null };
  render();
  try {
    const out = await uploadApk(file);
    state.upload.stage = 'Ready to install';
    // 200 means the org already had these exact bytes. Saying so is the difference between "my
    // upload did nothing" and "there was nothing to do", and only one of those sends someone
    // looking for a bug.
    toast(
      out.deduplicated ? 'Already in the library' : 'Build uploaded',
      `${out.app.packageName} ${out.app.versionName || ''} · ${bytes(out.app.sizeBytes)}`.replace(/\s+/g, ' '),
      'ok',
    );
    // ADR-0070: an arm64-only build on the farm's x86_64 devices would install and crash on launch.
    // Said at upload, where it can still be fixed by uploading the universal APK instead.
    if (out.abiCheck?.message) toast('This build may not run here', out.abiCheck.message, 'warn');
    await refreshApps();
  } catch (e) {
    state.upload.error = e.message;
    toast('Upload failed', e.message, 'bad');
  }
  setTimeout(() => { state.upload = null; render(); }, 2500);
  render();
}

function dropZone() {
  const input = h('input', {
    type: 'file',
    id: 'apk-input',
    accept: '.apk,application/vnd.android.package-archive',
    hidden: true,
    onchange: (e) => handleFile(e.target.files?.[0]),
  });

  const zone = h('label', { class: 'drop', for: 'apk-input' },
    h('span', { class: 'drop-icon' }, icon('upload', 20)),
    h('div', { class: 'stack tight' },
      h('p', { class: 'buildname', text: 'Drop an APK here' }),
      h('p', { class: 'help', text: 'Package, version and size are read on the farm. Re-uploading the same file is free — builds are keyed on their checksum.' }),
    ),
    h('span', { class: 'spacer' }),
    h('span', { class: 'btn primary', text: 'Select file' }),
    input,
  );

  for (const [event, over] of [['dragenter', true], ['dragover', true], ['dragleave', false], ['drop', false]]) {
    zone.addEventListener(event, (e) => {
      e.preventDefault();
      zone.classList.toggle('is-over', over);
      if (event === 'drop') handleFile(e.dataTransfer?.files?.[0]);
    });
  }
  return zone;
}

function uploadCard() {
  const u = state.upload;
  if (!u) return null;
  const done = u.stage === 'Ready to install';
  return card(null, { class: 'stack tight' },
    h('div', { class: 'row between' },
      h('code', { class: 'secondary', text: u.name }),
      h('span', { class: u.error ? 'bad-text' : done ? 'ok-text' : 'warn-text', id: 'upload-stage', text: u.error ? 'Failed' : done ? 'Ready to install' : `${u.stage} ${u.pct}%` }),
    ),
    h('div', { class: `bar ${u.error ? 'bad' : done ? 'ok' : ''}`.trim() },
      h('i', { id: 'upload-bar', style: { width: `${u.error || done ? 100 : u.pct}%` } })),
    u.error ? h('p', { class: 'error-text', text: u.error }) : null,
  );
}

/**
 * THE HOLD, SAID ONCE (ADR-0041).
 *
 * Whether anything on this page can go on a device was said in the subtitle, in a hold strip, and
 * in the tooltip of every disabled button — one fact in three places, and the rows got noisier each
 * time it was repeated. It lives here now, with the lease, and nothing below restates it.
 */
function holdBanner() {
  const held = heldSession();
  // A farm that is OFF says so, and offers Start. "None are ready — Go to the Fleet" sent somebody to
  // a Fleet with nothing to press, which is a loop rather than a way forward.
  const off = held ? null : hostOffBanner();
  if (off) return off;
  if (!held) {
    const ready = state.devices.filter((d) => d.state === 'READY');
    return h('div', { class: 'holdbanner idle' },
      h('span', { class: 'dot' }),
      h('span', { class: 'secondary', text: ready.length
        ? `Not holding a device. ${ready.length} ready.`
        : 'Not holding a device, and none are ready.' }),
      h('span', { class: 'spacer' }),
      btn('Go to the Fleet', 'ghost', () => go('#/fleet')),
    );
  }
  const detail = state.held?.id === held.id ? state.held : null;
  return h('div', { class: 'holdbanner' },
    h('span', { class: 'dot ok live' }),
    h('span', { class: 'secondary', text: `Holding ${deviceLabel(held)} · session ${short(held.id)}` }),
    detail?.expiresAt
      ? h('span', { class: 'secondary' }, '· ', ticker('until', detail.expiresAt, { suffix: ' left on the lease' }))
      : null,
    h('span', { class: 'spacer' }),
    btn('Open cockpit', 'primary', () => go(`#/sessions/${held.id}`)),
  );
}

function appsSubtitle() {
  const n = state.apps.length;
  const builds = `${n} build${n === 1 ? '' : 's'}`;
  const held = heldSession();
  if (!held) {
    return `${builds}. Installs live only inside a session, so hold a device before any of these can go anywhere.`;
  }
  const device = deviceById(held.deviceId);
  if (device && !(device.capabilities || []).includes('app-install')) {
    // Said here rather than discovered one disabled button at a time.
    return `${builds}. You are holding ${deviceLabel(held)}, which does not declare app-install — the API will refuse install, launch and uninstall on it.`;
  }
  return `${builds}. You are holding ${deviceLabel(held)}, so any of these can go on the device right now. `
    // "A clean state", not "the clean snapshot" (#345): a powerwash host has no snapshot to restore.
    + 'Releasing the device resets it to a clean state and removes whatever you installed.';
}

/**
 * ONE GRAMMAR FOR EVERY ROW (ADR-0041): what it is, one status sentence, one primary action, one
 * secondary. Installed, queued, failed and never-tried used to render differently in the same cell,
 * with a retry hidden behind a relabelled button.
 *
 * A FAILED INSTALL KEEPS ITS FAILURE ON THE ROW. It used to live in a card scoped to the last thirty
 * minutes, and after that the row looked exactly like a build nobody had tried. "Not installed" and
 * "tried, and the worker refused it" are different facts, and only one says read the error first.
 */
function buildRow(a) {
  const held = heldSession();
  const device = held ? deviceById(held.deviceId) : null;
  const canInstall = (device?.capabilities || []).includes('app-install');
  const on = held && installedOn(held.id)?.id === a.id;
  const last = state.actions.find((x) => x.appId === a.id && x.kind === 'install');
  const pending = !on && last?.state === 'PENDING' ? last : null;
  const failed = !on && last?.state === 'FAILED' ? last : null;

  /**
   * WHAT THE LAST LAUNCH DID, ON THE ROW (#345). Relaunch used to answer only with a toast, so the
   * row looked the same whether the app had opened or the worker had refused. The newest install
   * or launch of this build on the held session decides: a launch older than a reinstall says
   * nothing about the build now on the device.
   */
  const latest = on
    ? state.actions.find((x) => x.appId === a.id && x.sessionId === held.id && (x.kind === 'launch' || x.kind === 'install'))
    : null;
  const launch = latest?.kind === 'launch' ? latest : null;
  const launchNote = !launch ? null
    : launch.state === 'PENDING' ? { tone: 'warn', text: 'Launch queued for the worker’s next heartbeat' }
      : launch.state === 'DONE' ? { tone: 'ok', text: `Launched ${ago(launch.finishedAt || launch.requestedAt)}` }
        : { tone: 'bad', text: `Launch failed ${ago(launch.finishedAt || launch.requestedAt)}`, error: launch.error || 'The worker reported no reason.' };

  const status = on ? { tone: 'ok', text: `Installed on ${deviceLabel(held)}` }
    : pending ? { tone: 'warn', text: 'Queued for the worker’s next heartbeat' }
      : failed ? { tone: 'bad', text: `Install failed ${ago(failed.finishedAt || failed.requestedAt)}`, error: failed.error }
        : { tone: '', text: 'Not installed' };

  // A button disabled for want of a hold carries NO tooltip: the banner above says it, once.
  const gate = {
    disabled: !held || !canInstall,
    title: held && !canInstall ? 'This device does not declare app-install' : null,
  };
  const detailsOpen = state.appDetails === a.id;
  // On every row (#345). It used to be the second button only while nothing was installed, so the
  // sha256 and versionCode of the build actually ON the device were the ones you could not read.
  const details = btn(detailsOpen ? 'Hide details' : 'Details', 'ghost', () => { state.appDetails = detailsOpen ? null : a.id; render(); });
  const [primary, secondary] = on
    ? [btn('Relaunch', 'primary', () => runAction(a, 'launch'), gate),
       btn('Uninstall', 'ghost', () => runAction(a, 'uninstall'), gate)]
    : failed
      ? [btn('Retry', 'danger', () => runAction(a, 'install'), gate),
         btn('Read the error', 'ghost', () => installErrorDialog(a, failed))]
      : [btn('Install', 'primary', () => runAction(a, 'install'), { ...gate, disabled: gate.disabled || Boolean(pending) }),
         null];

  // `appsrow` beside `buildrow`: the Health and Infrastructure lists wear `buildrow` too, as flex rows.
  return h('div', { class: 'buildrow appsrow' },
    h('div', { class: 'build-id' },
      h('p', null,
        h('span', { class: 'buildname', text: a.label || a.packageName }), ' ',
        h('span', { class: 'secondary', text: a.versionName || (a.versionCode == null ? '' : `code ${a.versionCode}`) })),
      h('p', { class: 'build-meta', text: [
        a.packageName, bytes(a.sizeBytes), a.minSdk ? `minSdk ${a.minSdk}` : null, `uploaded ${ago(a.createdAt)}`,
      ].filter(Boolean).join(' · ') }),
    ),
    h('div', { class: 'build-status' },
      h('span', { class: 'row tight' },
        h('span', { class: `dot ${status.tone}`.trim() }),
        h('span', { class: status.tone ? `${status.tone}-text` : 'caption', text: status.text })),
      // The worker's own words, rendered as TEXT — this string came off a device via adb and is the
      // most attacker-influenced value on the page.
      status.error ? h('code', { class: 'build-error', text: status.error }) : null,
      launchNote
        ? h('span', { class: 'row tight' },
            h('span', { class: `dot ${launchNote.tone}` }),
            h('span', { class: 'caption', text: launchNote.text }))
        : null,
      // Text, for the same reason as the install error above: it came off a device.
      launchNote?.error ? h('code', { class: 'build-error', text: launchNote.error }) : null,
    ),
    h('div', { class: 'rowactions' }, primary, secondary, details),
    detailsOpen
      ? h('p', { class: 'build-meta build-details', text: [
          a.versionCode == null ? null : `versionCode ${a.versionCode}`,
          a.sha256 ? `sha256 ${a.sha256.slice(0, 16)}…` : null,
          a.filename || null,
          Array.isArray(a.abis) && a.abis.length ? a.abis.join(', ') : null,
        ].filter(Boolean).join(' · ') || 'Nothing more was read from this APK.' })
      : null,
  );
}

/** The whole error, where a row only has room for its first line. */
function installErrorDialog(app, action) {
  const d = $('dialog');
  const dev = deviceById(action.deviceId);
  fill(d,
    h('h2', { id: 'dialog-title', text: `Why ${app.label || app.packageName} did not install` }),
    h('p', { class: 'help mt-xs', text: `What the worker reported ${ago(action.finishedAt || action.requestedAt)}, on ${dev ? deviceName(dev) : short(action.deviceId)}.` }),
    h('pre', { class: 'failtext mt-md', text: action.error || 'The worker reported no reason.' }),
    h('div', { class: 'row end mt-xl' },
      btn('Open that session', 'ghost', () => { closeOverlays(); go(`#/sessions/${action.sessionId}`); }),
      btn('Done', 'primary', closeOverlays),
    ),
  );
  d.hidden = false;
  $('scrim').hidden = false;
  openedDialog();
  d.querySelector('.btn.primary')?.focus();
}

/**
 * The action lifecycle, as the system actually has it.
 *
 * The design once showed four stages — queued, picked up, running, succeeded/failed. The schema has
 * three, deliberately: a worker reports the OUTCOME and never the start, so "running" would be a
 * state nothing could ever leave if that worker died.
 */
function lifecycleCard() {
  return card('What happens to an install', { class: 'explainer' },
    timeline([
      { tone: 'warn', title: 'Queued', note: 'Accepted by the API. No worker has claimed it yet.' },
      { tone: 'ok', title: 'Succeeded', note: 'Reported only after the worker confirms it.' },
      { tone: 'bad', title: 'Failed', note: 'The worker’s own error, verbatim, on the row.' },
    ]),
    h('p', { class: 'caption mt-md', text: 'A worker picks up queued work on its next heartbeat, usually within 10 seconds. Nothing reports success before the worker confirms it.' }),
  );
}

/**
 * ONE EXPLAINER, NO ACTIVITY CARD (ADR-0041). The content of this screen is a list; a rail of two
 * cards beside it took the width the list needed. Recent activity is still on Fleet and Health, and
 * a build's own last attempt is on its row.
 */
function screenApps() {
  return h('div', { class: 'page-narrow' },
    pageHead([{ label: 'Farm' }], 'Apps', appsSubtitle()),
    holdBanner(),
    h('div', { class: 'apps-grid' },
      h('div', { class: 'stack apps-main' },
        dropZone(),
        uploadCard(),
        card('Build library', {
          aside: h('span', { class: 'caption', text: `${state.apps.length} build${state.apps.length === 1 ? '' : 's'}` }),
          class: 'flush',
        },
          state.apps.length
            ? h('div', null, state.apps.map(buildRow))
            : empty('No builds yet.', 'Upload an APK to start testing.'),
        ),
      ),
      lifecycleCard(),
    ),
  );
}

/* ---------------------------------------------------------------------------- screen: sessions */

/**
 * The Sessions route, which is now the Fleet's `live` lens with a page header on it.
 *
 * SPLIT RATHER THAN COPIED. A lens that reimplemented this table would be a second thing to keep
 * correct, and the two would disagree the first time somebody fixed a column in one of them — which
 * is precisely the four-places-to-keep-consistent problem the Fleet surface exists to end.
 */
function screenSessions() {
  return [
    pageHead([{ label: 'Farm' }], 'Sessions',
      'Every session this org has opened, newest first. A WebDriver suite creates these too.'),
    screenSessionsBody(),
  ];
}

/**
 * THE SESSIONS THIS FARM IS ACTUALLY RUNNING — one predicate, used by the Fleet's Live badge AND by
 * its table (D22).
 *
 * They disagreed. The badge counted live sessions; the table rendered `state.sessions` entire, so
 * the Live lens listed fifty ENDED rows under a tab showing no number. Two answers to one question,
 * derived from two places, which is the shape this console keeps having to fix — and the fix is
 * always to make the second one impossible rather than to correct it.
 */
const liveSessions = () => state.sessions.filter((s) => LIVE_SESSION_STATES.has(s.state) && s.deviceId);

/**
 * `rows` defaults to every session, because `#/sessions` IS the history and should stay so. Only
 * the Fleet's Live lens narrows it — that lens answers "what is running right now", and the page it
 * shares a body with answers something else.
 */
function screenSessionsBody(rows = state.sessions, { live = false } = {}) {
  return [
    card(null, { class: 'flush' },
      rows.length
        ? h('div', { class: 'tablewrap' }, h('table', { class: 'table wide' },
            h('thead', null, h('tr', null,
              ['State', 'Session', 'Run', 'Device', 'Region', 'Started', 'Duration', ''].map((t) => h('th', { text: t })))),
            h('tbody', null, rows.map((s) => {
              const st = SESSION_STATE[s.state] || { label: s.state, tone: '' };
              return h('tr', null,
                h('td', null, pill(st.label, st.tone, { live: s.state === 'ACTIVE' })),
                h('td', null, h('div', { class: 'stack none' },
                  /**
                   * THE TEST'S NAME, WHERE THE SUITE SENT ONE (`mfarm:name`, migration 048).
                   *
                   * ABOVE the id, never instead of it. The id is what `mfarm app install --session`
                   * takes and what the WebDriver URL carries in its password half — the caption at
                   * the foot of this table promises it in full — so the name is added to the cell
                   * rather than swapped into it.
                   */
                  s.name ? h('span', { class: 'fleet-name', text: s.name }) : null,
                  h('div', { class: 'row tight' },
                    h('code', { class: s.name ? 'caption' : '', text: s.id }),
                    btn('copy', 'tiny ghost', async () => {
                      try { await navigator.clipboard.writeText(s.id); toast('Session id copied', s.id, 'ok'); }
                      catch { toast('Could not copy', 'Select the text instead.', 'bad'); }
                    }),
                  ),
                )),
                // Both directions are navigable: a run lists its sessions, and a session names its
                // run. Without this the flat list is still flat — you can find a run only if you
                // already knew to look for it.
                h('td', null, s.run
                  ? btn(s.run.name || s.run.runId, 'tiny ghost',
                      () => go(`#/runs/${encodeURIComponent(s.run.runId)}`),
                      { title: s.run.name ? `Run ${s.run.runId}` : '' })
                  : h('span', { class: 'caption', text: '—' })),
                h('td', { text: deviceLabel(s) }),
                h('td', { text: s.region || '—' }),
                h('td', { class: 'caption', text: s.startedAt ? ago(s.startedAt) : ago(s.createdAt), title: when(s.startedAt || s.createdAt) }),
                h('td', null, s.startedAt && !s.endedAt
                  ? ticker('since', s.startedAt)
                  : h('span', { class: 'tnum', text: duration(s.startedAt, s.endedAt) })),
                h('td', { class: 'right' }, btn('Open', 'tiny ghost', () => go(`#/sessions/${s.id}`))),
              );
            })),
          ))
        // "Start one from Devices" outlived Devices: it became a lens on this very screen in the
        // four-lens redesign, so the empty state was sending people to a page that no longer exists.
        : h('div', { class: 'stack tight' },
          // The Live lens lists only LIVE sessions, so "No sessions yet" there was false on any farm
          // that had ever run one (#345). The history page's empty state is still the right one.
          empty(live ? 'Nobody is holding a device right now.' : 'No sessions yet.',
            'Start one from Capacity, or point a WebDriver suite at the hub.'),
          // Both halves of that sentence as controls — it named two places and linked neither.
          h('div', { class: 'row tight' },
            btn('Go to Capacity', 'ghost', () => go('#/fleet')),
            btn('Copy WebDriver URL', 'ghost', async () => {
              try {
                await navigator.clipboard.writeText(webdriverUrl());
                toast('Copied', webdriverUrl(), 'ok');
              } catch {
                toast('Could not copy', `The clipboard was refused. The URL is ${webdriverUrl()}`, 'bad');
              }
            }))),
    ),
    // The full id, never a prefix: it is what `mfarm app install --session` needs and what the
    // WebDriver URL carries in its password half, and neither accepts eight characters.
    h('p', { class: 'caption mt-md', text: 'Ids are shown in full because that is the form every client needs.' }),
  ];
}



/* ---------------------------------------------------------------------------- runs */

/**
 * How a run's build reads, and it deliberately refuses to guess.
 *
 * `buildCount` is what separates the three real cases. A run whose sessions installed nothing is
 * not the same as one that installed two different builds, and `build: null` alone cannot tell
 * them apart — so the middle case says so in words rather than showing an em-dash that reads as
 * "no build" for a run that had two.
 */
function runBuild(run) {
  if (run.build) {
    return h('span', { class: 'row tight' },
      h('code', { text: run.build.packageName }),
      run.build.versionName ? h('span', { class: 'caption', text: run.build.versionName }) : null,
    );
  }
  if (run.buildCount > 1) {
    return h('span', { class: 'caption', text: `${run.buildCount} builds`,
      title: 'The sessions in this run installed different builds, so there is no single one to name.' });
  }
  return h('span', { class: 'caption', text: '—' });
}

/** One tile on the run detail header, in the shape the health screen already uses. */
/**
 * How a run's outcome reads, and the one distinction it must never blur.
 *
 * A run with no reported tests has NOT passed. Nobody measured it. WebDriver has no concept of an
 * assertion, so unless the suite called `POST /v1/sessions/:id/result` the farm knows only that
 * some sessions opened and closed — and rendering that as a green "0 failed" would put a
 * reassuring number on a run that was never checked, which is the exact inference the whole
 * outcome-reporting design refuses to make.
 *
 * So: "Not reported", in words, with the link to how to fix it.
 */
function runOutcome(run) {
  const t = run.tests || { total: 0, passed: 0, failed: 0, skipped: 0, sessionsReporting: 0 };
  /**
   * THE CATEGORY COMES FROM THE SERVER (`run.outcome`), the counts from `tests`.
   *
   * This function used to decide the category itself, which was fine while it was the only place
   * that asked. The moment Runs grew a `status=` filter there were two derivations of one question
   * — and a list that selects rows by one rule and labels them by another is the D35 family exactly:
   * four surfaces answering "what happened here" from different tables. `outcome` is missing only
   * on a payload older than this deploy, so the old rule stays as the fallback rather than as the
   * rule.
   */
  const outcome = run.outcome ?? (t.total === 0 ? 'not-reported' : t.failed > 0 ? 'failed' : 'passed');
  if (outcome === 'not-reported') {
    return h('span', {
      class: 'caption', text: 'Not reported',
      title: 'Your suite has not reported any outcomes. The farm does not run your tests and '
        + 'cannot judge them — add a POST /v1/sessions/:id/result call to your afterEach.',
    });
  }
  return h('span', { class: 'row tight' },
    outcome === 'failed' ? pill(`${t.failed} failed`, 'bad') : pill('all passed', 'ok'),
    h('span', { class: 'caption tnum', text: `${t.passed}/${t.total}` }),
    t.skipped > 0 ? h('span', { class: 'caption', text: `${t.skipped} skipped` }) : null,
  );
}

/**
 * The caveat that belongs next to any partially-reported run.
 *
 * Reported only when it is true and interesting: some sessions spoke and others did not, so the
 * counts describe part of the run. Silence about that would make a partial pass look like a whole
 * one.
 */
/**
 * One timeline entry, as a tone, a title and a note.
 *
 * A TABLE OF KINDS RATHER THAN A CHAIN OF IFS, so that a kind added to `execution_events` and not
 * added here renders as itself instead of vanishing. That is the failure mode worth designing
 * against: a timeline is read as complete, so an entry silently dropped is worse than an ugly one.
 */
const RUN_EVENT = {
  'run-created':            { tone: 'info',   title: 'Run created' },
  'session-queued':         { tone: 'warn',   title: 'Waiting for a device' },
  'device-allocated':       { tone: 'accent', title: 'Device allocated' },
  'session-active':         { tone: 'ok',     title: 'Session started' },
  'build-install-started':  { tone: 'info',   title: 'Installing the build' },
  'build-install-finished': { tone: 'ok',     title: 'Build installed' },
  'test-failed':            { tone: 'bad',    title: 'Test failed' },
  'artifact-created':       { tone: 'info',   title: 'Evidence captured' },
  'session-ended':          { tone: '',       title: 'Session ended' },
  'device-released':        { tone: '',       title: 'Device released' },
  // AMBER, NOT RED. The farm having a problem is not the test failing, and this screen keeps those
  // apart everywhere else.
  incident:                 { tone: 'warn',   title: 'The farm had a problem' },
  'run-completed':          { tone: 'ok',     title: 'Run completed' },
};

function runEventLine(e) {
  const meta = RUN_EVENT[e.kind] || { tone: '', title: e.kind };
  const d = e.detail || {};

  /**
   * The note is per-kind because a shared one would be useless for all of them. A queue wait's
   * interesting number is how long it waited; a failure's is which test and why.
   */
  let note = '';
  if (e.kind === 'test-failed') {
    note = [d.test, d.message].filter(Boolean).join(' — ');
  } else if (e.kind === 'session-queued' && d.queuedMs != null) {
    note = `waited ${Math.round(d.queuedMs / 1000)}s`;
  } else if (e.kind === 'artifact-created') {
    // Says WHAT it is evidence of. A screenshot taken for a failure and one somebody took from the
    // console are the same row otherwise, and they mean completely different things.
    note = d.context?.source === 'test-failure'
      ? `${d.kind} for ${d.context.test ?? 'a failed test'}`
      : `${d.kind}`;
  } else if (e.kind === 'incident') {
    note = d.detail || d.reason || '';
  } else if (e.kind === 'build-install-finished' && d.packageName) {
    note = d.packageName;
  } else if (e.kind === 'session-ended' && d.reason) {
    note = String(d.reason).replace(/_/g, ' ');
  }

  // The clock first, because the question a timeline answers is "in what order, and how far apart".
  const when = e.occurredAt ? new Date(e.occurredAt).toLocaleTimeString() : '';
  return { tone: meta.tone, title: meta.title, note: [when, note].filter(Boolean).join(' · ') };
}

function runPartialNote(run) {
  const t = run.tests || {};
  const reporting = t.sessionsReporting ?? 0;
  const total = run.sessions?.total ?? 0;
  if (!t.total || reporting === 0 || reporting >= total) return null;
  return h('p', { class: 'caption',
    text: `Only ${reporting} of ${total} sessions reported results — these counts cover part of the run.` });
}

function runStat(label, value, note) {
  return card(null, { class: 'stat stack tight' },
    h('p', { class: 'micro', text: label }),
    h('p', { class: 'row tight' }, value),
    h('p', { class: 'caption', text: note }),
  );
}

/**
 * The filter bar over the Runs table.
 *
 * SEARCH IS DEBOUNCED AND THE INPUT IS NOT RE-CREATED ON EVERY KEYSTROKE. `render()` replaces the
 * screen wholesale, so an input rebuilt per character loses focus and the caret — the bug that makes
 * a search box feel broken. The element is cached across renders and only its value is authoritative.
 *
 * The status words are the badge's own: a chip called "passed" and a row reading "all passed" have
 * to be the same question, and the server derives both from one expression (see `runs.ts`).
 */
let runSearchInput = null;
let runSearchTimer = null;
/**
 * The chips, built once and kept.
 *
 * FOR THE SAME REASON THE SEARCH INPUT IS CACHED, and it took a second defect to see it. `render()`
 * replaces the screen wholesale and the poll calls it whenever fleet data changed — which on a live
 * farm is most five-second ticks. A button rebuilt between a mousedown and the mouseup that follows
 * never receives the click at all: the press lands on an element that is no longer in the document,
 * and the chip is left looking focused above a list it never filtered. No request is made, which is
 * how it is told apart from a filter that ran and returned the wrong rows.
 *
 * Kept elements, class updated per render. The handler closes over `value` only, so it stays correct
 * however often the surrounding screen is rebuilt.
 */
const runChips = new Map();

function runsFilterBar() {
  if (!runSearchInput) {
    runSearchInput = h('input', {
      class: 'field', type: 'search', placeholder: 'Search run id or name…',
      value: state.runsQuery.q, autocomplete: 'off',
    });
    runSearchInput.addEventListener('input', () => {
      clearTimeout(runSearchTimer);
      // Long enough that a typed word is one request, short enough to feel immediate.
      runSearchTimer = setTimeout(async () => {
        state.runsQuery.q = runSearchInput.value.trim();
        state.runsQuery.cursor = null;
        writeRunsHash();
        await refreshRuns();
        render();
      }, 250);
    });
  }
  runSearchInput.value = state.runsQuery.q;

  const chip = (value, label) => {
    let el = runChips.get(value);
    if (!el) {
      el = btn(label, 'tiny ghost', async () => {
        // Pressing the active chip clears it, so the filter needs no separate "all" affordance.
        state.runsQuery.status = state.runsQuery.status === value ? '' : value;
        state.runsQuery.cursor = null;
        writeRunsHash();
        await refreshRuns();
        render();
      });
      runChips.set(value, el);
    }
    // The only thing that varies per render. Written directly rather than by rebuilding, which is
    // the whole point of keeping the element.
    el.className = state.runsQuery.status === value ? 'btn tiny' : 'btn tiny ghost';
    // Which filter is on, for a screen reader too (#345): the lit chip was colour alone.
    el.setAttribute('aria-pressed', String(state.runsQuery.status === value));
    return el;
  };

  return h('div', { class: 'row between mb-gap' },
    h('div', { class: 'row tight' }, runSearchInput),
    h('div', { class: 'row tight', role: 'group', 'aria-label': 'Show only' },
      RUN_FILTERS.map(([value, label]) => chip(value, label))),
  );
}

/**
 * THE RUNS FILTER IS IN THE ADDRESS (#345) — `#/runs?status=failed&q=4471` — as the AI list's is,
 * so a reload or a pasted link shows the same list. REPLACED, never pushed: a filter is a way of
 * looking at the page, and pushing made Back step through every chip pressed.
 */
const RUN_FILTERS = [['failed', 'Failed'], ['passed', 'Passed'], ['not-reported', 'Not reported'], ['live', 'Live']];

export function runsHash(q = state.runsQuery) {
  const qs = new URLSearchParams();
  if (q.status) qs.set('status', q.status);
  if (q.q) qs.set('q', q.q);
  const query = qs.toString();
  return `#/runs${query ? `?${query}` : ''}`;
}

function writeRunsHash() {
  if (state.route.name === 'runs' && location.hash !== runsHash()) history.replaceState(null, '', runsHash());
}

/**
 * On arrival at `#/runs`. A query in the address wins, because somebody pasted or reloaded it. A
 * bare `#/runs` — the sidebar, a breadcrumb, Back from a run — keeps the filter the list was left
 * with and writes it into the address, so the two never disagree. Returns whether the filter
 * changed, so the caller knows to fetch.
 */
export function syncRunsFilter(intent = {}) {
  const rq = state.runsQuery;
  if (!Object.keys(intent).length) { writeRunsHash(); return false; }
  const status = RUN_FILTERS.some(([k]) => k === intent.status) ? intent.status : '';
  const q = String(intent.q || '').trim();
  if (status === rq.status && q === rq.q) return false;
  rq.status = status;
  rq.q = q;
  rq.cursor = null;
  return true;
}

function screenRuns() {
  const rows = state.runs;
  const filtered = Boolean(state.runsQuery.q || state.runsQuery.status);
  return [
    pageHead([{ label: 'Farm' }], 'Runs',
      'One row per CI job, not per test. A suite joins a run by setting the mfarm:runId capability.'),
    runsFilterBar(),
    card(null, { class: 'flush' },
      rows.length
        ? h('div', { class: 'tablewrap' }, h('table', { class: 'table wide' },
            h('thead', null, h('tr', null,
              ['Run', 'Tests', 'Build', 'Sessions', 'Live', 'Started', 'Last activity', ''].map((t) => h('th', { text: t })))),
            h('tbody', null, rows.map((r) => h('tr', null,
              /**
               * THE NAME ON TOP, THE ID UNDER IT — and both, always, when there are two.
               *
               * `mfarm:runId` is the join key back to CI (a number, from `$GITHUB_RUN_ID`) and
               * `mfarm:runName` is what a person scans for ("this morning's expenses run"). A row
               * that showed only the name would break the click-through to the CI job that is half
               * the reason the id exists; one that showed only the id is what this table was, and
               * is unreadable at CI volume. A run that sent no name keeps the id alone rather than
               * growing an empty line.
               */
              h('td', null, r.name
                ? h('span', { class: 'stack none' },
                    h('span', { class: 'fleet-name', text: r.name }),
                    h('code', { class: 'caption', text: r.runId }))
                : h('code', { text: r.runId })),
              h('td', null, runOutcome(r)),
              h('td', null, runBuild(r)),
              h('td', { class: 'tnum', text: String(r.sessions.total) }),
              // Live is the ONLY honest "still going" signal: a run has no end of its own, and a
              // sequential suite has no live session at all between two tests. So this is reported
              // as a count of sessions rather than dressed up as a run status.
              h('td', null, r.sessions.live > 0
                ? pill(`${r.sessions.live} live`, 'ok', { live: true })
                : h('span', { class: 'caption', text: '—' })),
              h('td', { class: 'caption', text: r.firstSessionAt ? ago(r.firstSessionAt) : ago(r.createdAt),
                title: when(r.firstSessionAt || r.createdAt) }),
              h('td', { class: 'caption', text: r.lastActivityAt ? ago(r.lastActivityAt) : '—',
                title: r.lastActivityAt ? when(r.lastActivityAt) : '' }),
              h('td', { class: 'right' }, btn('Open', 'tiny ghost', () => go(`#/runs/${encodeURIComponent(r.runId)}`))),
            ))),
          ))
        /**
         * TWO DIFFERENT EMPTIES, and telling them apart is the whole point. "No runs yet" under an
         * active filter is a lie that sends somebody to check their CI configuration when the
         * answer is that they typed a name with a typo in it.
         */
        : filtered
          ? empty('No runs match that.',
              'Nothing here has that id or name under the filters you have set. Clear them to see the whole list.')
          : empty('No runs yet.',
              'Add mfarm:runId to your suite\'s capabilities — any id your CI already has will do. '
              + 'The farm groups sessions by it; it does not run your tests and cannot judge them.'),
    ),
    // Only where there IS another page. A permanently visible "Load more" that does nothing on the
    // last page is the control people learn to distrust.
    state.runsQuery.more
      ? h('div', { class: 'row center mt-md' },
          btn(state.runsQuery.loading ? 'Loading…' : 'Load more', 'ghost', async () => {
            if (state.runsQuery.loading) return;
            state.runsQuery.loading = true;
            render();
            try {
              await refreshRuns({ append: true });
            } finally {
              state.runsQuery.loading = false;
              render();
            }
          }))
      : null,
    h('p', { class: 'caption mt-md',
      text: 'Pass and fail come from the suite, never from the farm — WebDriver has no concept of '
        + 'an assertion. A run reading "Not reported" ran, but nothing told us how it went: post to '
        + '/v1/sessions/:id/result from an afterEach.' }),
  ];
}

function screenRun(id) {
  const d = state.runDetail;

  // Two different empty states, because they mean opposite things to the person reading them. A
  // fetch that has not landed is a spinner's worth of nothing; a fetch that came back with nothing
  // is a wrong id, and telling someone "loading" forever for a typo is the worse of the two.
  if (!d || d.id !== id || !d.loaded) {
    return [pageHead([{ label: 'Farm' }, { label: 'Runs', to: '#/runs' }], id, 'Loading…')];
  }
  if (!d.run) {
    return [
      pageHead([{ label: 'Farm' }, { label: 'Runs', to: '#/runs' }], id),
      card(null, {}, empty('No run by that name.',
        'Runs are scoped to this org, so an id from someone else\'s farm will not resolve here.')),
    ];
  }

  const run = d.run;
  const failures = d.failures || [];
  const incidents = d.incidents || [];
  const started = run.firstSessionAt || run.createdAt;

  return h('div', { class: 'page-narrow' },
    /**
     * BUILD AND START MOVED UP HERE (ADR-0041). They were two of the session table's eight columns
     * and identical on every row of a run whose sessions agreed — a table that needed 760px to say
     * the same thing eight times. The id stays in the sub-line: it is what somebody pastes into CI.
     */
    pageHead([{ label: 'Farm' }, { label: 'Runs', to: '#/runs' }], run.name || run.runId, null,
      runVerdict(run),
      h('p', { class: 'run-sub', text: [
        run.name ? run.runId : null,
        `${run.sessions.total} session${run.sessions.total === 1 ? '' : 's'}`,
        `${run.sessions.live} still live`,
        started ? `started ${ago(started)}` : null,
        run.build
          ? `${run.build.packageName}${run.build.versionName ? `@${run.build.versionName}` : ''}`
          : run.buildCount > 1 ? `${run.buildCount} builds` : null,
      ].filter(Boolean).join(' · ') })),

    h('div', { class: 'factgrid' }, runFacts(run, started)),
    runPartialNote(run),

    /**
     * FAILURES AND WHAT THE FARM SAW, SIDE BY SIDE (ADR-0041) — which is how the judgement is
     * actually made. Stacked, you scrolled past eleven failures to learn the phone dropped off USB
     * during them. They stay SEPARATE cards: attaching an incident to whichever test was running
     * would be a claim the farm cannot support.
     */
    failures.length || incidents.length
      ? h('div', { class: `run-judge${failures.length && incidents.length ? '' : ' single'}` },
          failures.length ? runFailuresCard(failures) : null,
          incidents.length ? runFarmCard(incidents) : null)
      : null,

    flakeCard(failures),

    /**
     * WHAT HAPPENED, AND WHEN (migration 030, and 042 for the test lines). Red is reserved: a
     * `test-failed` is `bad`, an `incident` is `warn`, for the same reason the two cards above are
     * separate.
     */
    d.events?.length
      ? card('What happened', {},
          h('p', { class: 'help' },
            'Every state change this run went through, in order. Red is a test the suite reported '
            + 'as failed; amber is a problem the farm had.'),
          h('div', { class: 'mt-md' }, timeline(d.events.map(runEventLine))))
      : null,

    runSessionsCard(d, failures),
  );
}

/** The run's outcome as one pill beside its name. Unreported is never drawn as a pass. */
function runVerdict(run) {
  const t = run.tests || {};
  if (!t.total) {
    return pill('Not reported', '', { dot: false,
      title: 'Your suite has not reported any outcomes. The farm does not run your tests and cannot judge them.' });
  }
  return t.failed > 0
    ? pill(`${t.failed} of ${t.total} tests failed`, 'bad')
    : pill(`all ${t.total} tests passed`, 'ok');
}

function runFact(label, value, note, tone = '') {
  return h('div', { class: `fact ${tone}`.trim() },
    h('p', { class: 'micro', text: label }),
    h('p', { class: 'fact-v tnum', text: value }),
    note ? h('p', { class: 'caption', text: note }) : null,
  );
}

/**
 * The strip. DEVICE MINUTES carries the backend's cost sentence VERBATIM (ADR-0039): the rate is per
 * HOST and a host carries several devices, so the note says what share was taken — the console
 * does no arithmetic of its own on money.
 */
function runFacts(run, started) {
  const t = run.tests || {};
  const cost = run.cost;
  const symbol = cost ? ((cost.note.match(/([^\s\d.,≈]+)\d/) || [])[1] || '') : '';
  return [
    runFact('Tests', !t.total ? '—' : t.failed ? `${t.failed} failed` : 'passed',
      t.total
        ? `${t.passed} of ${t.total} passed${t.skipped ? `, ${t.skipped} skipped` : ''}`
        : 'The suite has to tell us; the farm cannot see assertions',
      t.failed ? 'bad' : ''),
    runFact('Sessions', String(run.sessions.total), `${run.sessions.ended} ended, ${run.sessions.live} live`),
    runFact('Build',
      run.build ? (run.build.versionName || run.build.packageName) : run.buildCount > 1 ? `${run.buildCount} builds` : '—',
      run.buildCount > 1 ? 'The sessions did not agree' : run.build ? run.build.packageName : 'Nothing was installed by the farm'),
    // SPAN, not duration: first session to last activity. A run has no end.
    runFact('Span', started ? duration(started, run.lastActivityAt) : '—', 'First session to last activity'),
    run.deviceMinutes === undefined || run.deviceMinutes === null ? null
      : runFact('Device minutes', String(run.deviceMinutes),
          cost
            ? `≈ ${symbol}${Math.round(cost.inr).toLocaleString()} · ${cost.note.replace(/^≈\s*/, '')}`
            : 'No hourly rate is configured, so no cost is shown',
          'warn'),
  ];
}

function runFailuresCard(failures) {
  return card(`Failures (${failures.length})`, { class: 'judge-fail' },
    h('div', { class: 'stack' }, failures.map((f) => h('div', { class: 'stack tight failitem' },
      h('p', { class: 'row tight' },
        h('strong', { text: f.name }),
        // What KIND of failure, when the suite said. Absent is NOT "the product's fault".
        f.failureClass ? failureTag(f.failureClass, f.failureReason) : null,
      ),
      f.failure
        ? h('pre', { class: 'failtext', text: f.failure })
        : h('p', { class: 'caption', text: 'No message was reported with this failure.' }),
      h('p', { class: 'row tight' },
        /**
         * "WATCH" ONLY WHERE THERE IS SOMETHING TO WATCH (`hasVideo`, from the API). `#watch` is an
         * INTENT: the cockpit opens on Evidence and seeks to this failure.
         */
        f.hasVideo
          ? btn('Watch the failure', 'tiny primary',
              () => go(`#/sessions/${f.sessionId}?watch=${encodeURIComponent(f.id)}`))
          : btn('Open the session', 'tiny ghost', () => go(`#/sessions/${f.sessionId}`)),
        btn('Share link', 'tiny ghost', () => shareDialog(f),
          { title: 'A link that shows this one failure to somebody with no account here' }),
      ),
      aiExplainBlock(f.sessionId),
      f.history ? h('p', { class: 'caption', text: historyLine(f.history) }) : null,
    ))),
  );
}

function runFarmCard(incidents) {
  return card(`What the farm saw (${incidents.length})`, { class: 'judge-farm' },
    h('p', { class: 'help' },
      'Problems MFARM detected with the device or the harness. These are not test failures — but a '
      + 'failure that overlaps one is worth re-running before you believe it.'),
    h('div', { class: 'stack mt-md' }, incidents.map((i) => h('div', { class: 'row tight' },
      failureTag(i.class, i.reason),
      h('span', { class: 'caption mono', text: i.device || '—' }),
      h('span', { class: 'caption', text: i.detail || FAILURE_REASON_LABEL[i.reason] || i.reason }),
      h('span', { class: 'caption', text: ago(i.occurredAt) }),
    ))),
  );
}

/** "also failed in 6 of the other 19 runs" — the other runs, because this one is the failure. */
function historyLine(history) {
  const others = (history.runs || []).filter((r) => !r.current);
  if (!others.length) return 'The first run to report this test — there is nothing to compare it with yet.';
  const failed = others.filter((r) => r.outcome === 'failed').length;
  return failed
    ? `Also failed in ${failed} of the other ${others.length} run${others.length === 1 ? '' : 's'} that reported it.`
    : `Passed in all ${others.length} other run${others.length === 1 ? '' : 's'} that reported it.`;
}

/**
 * A PLAIN VERDICT FOR A STRIP OF DOTS (ADR-0039). A test that alternates is telling you something
 * different from one that just broke, and a person should not have to count cells to tell which.
 *
 * "Other runs", never "earlier": opened weeks later, the run being viewed sits in the OLDEST slot
 * and most of the others are after it.
 */
export function flakeVerdict(history) {
  const runs = history?.runs || [];
  const others = runs.filter((r) => !r.current);
  const otherFails = others.filter((r) => r.outcome === 'failed').length;
  const fails = runs.filter((r) => r.outcome === 'failed').length;
  if (!others.length) return { tone: '', text: 'nothing to compare yet' };
  if (otherFails === 0) return { tone: 'bad', text: `newly broken — the other ${others.length} passed` };
  if (otherFails === others.length) return { tone: 'bad', text: `failing every time — ${fails} of ${runs.length} runs` };
  return { tone: 'warn', text: `flaky — fails about 1 run in ${Math.max(2, Math.round(runs.length / fails))}` };
}

function flakeCard(failures) {
  const seen = new Set();
  const rows = failures.filter((f) => f.history?.runs?.length && !seen.has(f.name) && seen.add(f.name));
  if (!rows.length) return null;
  const most = Math.max(...rows.map((f) => f.history.runs.length));
  return card(`Across the last ${most} run${most === 1 ? '' : 's'}`, {},
    h('p', { class: 'help', text: 'Same test name, same organisation, one dot per run — a run that failed and then passed on retry counts as a failure, because that is the pattern worth seeing.' }),
    h('div', { class: 'stack mt-md' }, rows.map((f) => {
      const v = flakeVerdict(f.history);
      return h('div', { class: 'flakerow' },
        h('span', { class: 'flakename', text: f.name }),
        h('span', {
          class: 'flakestrip', role: 'img',
          'aria-label': `${f.history.failedCount} failed of ${f.history.runs.length} runs`,
        }, f.history.runs.map((r) => h('span', {
          class: `flakecell ${r.outcome === 'failed' ? 'fail' : 'pass'}${r.current ? ' now' : ''}`,
          title: `${r.name || r.runId} · ${r.outcome}${r.current ? ' · this run' : ''} · ${ago(r.at)}`,
        }))),
        // A word beside the colour, always: the strip alone is colour-only.
        h('span', { class: v.tone ? `flakeverdict ${v.tone}-text` : 'flakeverdict caption', text: v.text }),
      );
    })),
  );
}

/**
 * FOUR COLUMNS, NOT EIGHT (ADR-0041). Build and start went to the header; the session's name and id
 * went INTO the tests cell, which is where a multi-test session now names what it ran.
 */
function runSessionsCard(d, failures) {
  const failedBySession = new Map();
  for (const f of failures) {
    if (!failedBySession.has(f.sessionId)) failedBySession.set(f.sessionId, []);
    failedBySession.get(f.sessionId).push(f);
  }
  return card('Sessions', { class: 'flush' },
    d.sessions.length
      ? h('div', { class: 'tablewrap' }, h('table', { class: 'table runsessions' },
          h('thead', null, h('tr', null,
            ['State', 'Tests in this session', 'Device', 'Duration', ''].map((t) => h('th', { text: t })))),
          h('tbody', null, d.sessions.map((sn) => {
            const st = SESSION_STATE[sn.state] || { label: sn.state, tone: '' };
            const live = LIVE_SESSION_STATES.has(sn.state);
            const device = deviceById(sn.deviceId);
            return h('tr', null,
              // The outcome where there is one; the session's own state where the suite said nothing.
              h('td', null, live ? pill(st.label, st.tone, { live: sn.state === 'ACTIVE' })
                : sn.tests?.failed ? pill('Failed', 'bad')
                  : sn.tests?.total ? pill('Passed', 'ok')
                    : pill(st.label, st.tone)),
              h('td', null, sessionTestsCell(sn, failedBySession.get(sn.id) || [])),
              // Named by what it is, never the worker's local handle.
              h('td', { text: device ? deviceName(device) : (sn.device || '—') }),
              h('td', null, sn.startedAt && !sn.endedAt
                ? ticker('since', sn.startedAt)
                : h('span', { class: 'tnum', text: duration(sn.startedAt, sn.endedAt) })),
              h('td', { class: 'right' }, btn('Open', 'tiny ghost', () => go(`#/sessions/${sn.id}`))),
            );
          })),
        ))
      : empty('This run has no sessions.',
          'It was named by a session that never got a device — every one of its allocations failed.'),
  );
}

/**
 * THE TESTS A SESSION RAN, NAMED IN ITS ROW.
 *
 * Failed tests are named straight away: the run already carries them. Passed ones cost a request per
 * session, so the count is a control that unfolds them — a run of a hundred sessions must not fire a
 * hundred fetches to draw a table. A session that reported nothing says so rather than offering a
 * drawer that opens onto nothing.
 */
function sessionTestsCell(sn, failed) {
  const t = state.runTests[sn.id];
  const open = !!t?.open;
  const line = (status, name) => h('span', { class: 'row tight testline' },
    h('span', { class: `dot ${status === 'failed' ? 'bad' : status === 'skipped' ? 'warn' : 'ok'}` }),
    h('span', { class: status === 'failed' ? 'bad-text' : null, text: name || 'unnamed test' }));

  const names = open
    ? (t.loading ? h('p', { class: 'caption', text: 'Loading…' })
      : t.error ? h('p', { class: 'bad-text caption', text: `These could not be read: ${t.error}` })
        : t.items.length ? t.items.map((r) => line(r.status, r.name))
          : h('p', { class: 'caption', text:
              'This session reported no tests. The count beside it comes from the run’s rollup, '
              + 'so a session showing one here has had its results removed.' }))
    : failed.length ? failed.map((f) => line('failed', f.name))
      : sn.name ? h('span', { class: 'fleet-name', text: sn.name })
        : null;

  const control = sn.tests?.total
    ? h('button', {
        class: 'linkish row tight', type: 'button',
        'aria-expanded': open ? 'true' : 'false',
        title: open ? 'Hide these tests' : 'Name every test this session ran',
        onclick: () => toggleSessionTests(sn.id),
      },
        h('span', { class: 'caption tnum', text: `${sn.tests.passed}/${sn.tests.total}` }),
        h('span', { class: 'caption', text: open ? 'hide' : 'show all' }),
        h('span', { class: `caret ${open ? 'open' : ''}`.trim(), text: '›' }))
    : h('span', { class: 'caption', text: 'Not reported' });

  return h('div', { class: 'stack none testcell' }, names, control, h('code', { class: 'caption', text: short(sn.id) }));
}


/* ---------------------------------------------------------------------------- element inspector */

/**
 * Turn the inspector on, and take the first dump.
 *
 * Off by default and never automatic: reading the tree costs an adb round trip on the device
 * someone is using, and a mode that silently swallows taps must be one you chose.
 */
async function toggleInspect() {
  if (state.inspect.on) {
    state.inspect = { on: false, nodes: [], picked: null, at: null, loading: false, error: null };
    if (state.live) state.live.inspectMode = false;
    paintHighlight();
    render();
    return;
  }
  state.inspect.on = true;
  if (state.live) state.live.inspectMode = true;
  render();
  await refreshHierarchy();
}

async function refreshHierarchy() {
  if (!state.live) { toast('Not connected', 'Open the live view first.', 'warn'); return; }
  state.inspect.loading = true;
  state.inspect.error = null;
  render();
  try {
    const out = await state.live.uiDump();
    state.inspect.nodes = parseHierarchy(out.xml);
    state.inspect.at = out.takenAt || new Date().toISOString();
    // The old pick describes the old screen. Keep it only if the same node is still there.
    if (state.inspect.picked) {
      const again = state.inspect.nodes.find((n) =>
        n.cls === state.inspect.picked.cls && n.x1 === state.inspect.picked.x1 && n.y1 === state.inspect.picked.y1);
      state.inspect.picked = again || null;
    }
  } catch (e) {
    state.inspect.error = e.message;
    state.inspect.nodes = [];
  } finally {
    state.inspect.loading = false;
    render();
    paintHighlight();
  }
}

/** A click on the device while inspecting: pick the smallest node under it. */
function inspectPick(x, y) {
  if (!state.inspect.on) return;
  if (!state.inspect.nodes.length) { void refreshHierarchy(); return; }
  state.inspect.picked = nodeAt(state.inspect.nodes, x, y);
  render();
  paintHighlight();
}

/**
 * Draw the selection box over the video.
 *
 * In the taps layer, which is `pointer-events: none`, and ONLY while inspecting — the standing rule
 * is that nothing overlays the device screen, and this is the one deliberate exception: showing you
 * which rectangle you picked is the entire feature, it exists only in a mode you turned on, and it
 * disappears the moment you turn it off.
 *
 * Painted rather than rendered, so a poll cannot make the box flicker.
 */
function paintHighlight() {
  const st = state.stage;
  if (st?.root) st.root.dataset.inspect = state.inspect.on ? 'on' : 'off';
  const layer = st?.frame?.querySelector('.dev-taps');
  if (!layer) return;
  layer.querySelector('.insp-box')?.remove();

  const n = state.inspect.on ? state.inspect.picked : null;
  const video = st.video;
  if (!n || !video?.videoWidth) return;

  // Device pixels -> rendered pixels. `videoWidth` is the device's own panel, and the element is
  // whatever the zoom left it at, so the ratio is the only honest way to place this.
  const k = video.offsetWidth / video.videoWidth;
  const box = h('div', { class: 'insp-box' },
    h('span', { class: 'insp-tag', text: n.cls.split('.').pop() }));
  Object.assign(box.style, {
    left: `${n.x1 * k}px`, top: `${n.y1 * k}px`,
    width: `${(n.x2 - n.x1) * k}px`, height: `${(n.y2 - n.y1) * k}px`,
  });
  layer.append(box);
}

/* --------------------------------------------------------- the screen without video (M4) */

/**
 * Does this device get the screen-without-video view?
 *
 * Any device that cannot stream but can show its screen some other way — a picture, its element
 * tree, or both. That is every handset (ADR-0008: no stream on the physical tier), and it is the
 * case M4 exists for: an app that sets FLAG_SECURE renders as a black rectangle even in a video,
 * while its element tree reads back whole, so the tree is how such a screen is operated at all.
 */
export function stillMode(caps) {
  return !caps.includes('screen-stream') && (caps.includes('screenshot') || caps.includes('ui-hierarchy'));
}

/** How long the screen is given to change after an input, and then to settle, before each read. */
const STILL_SETTLE_MS = 700;
const STILL_SETTLED_MS = 2600;

/**
 * Device pixels for a point on the frame. Clamped, because a drag that ends past the edge must
 * still name a point on the screen rather than one off it.
 */
export function stillPoint(rect, clientX, clientY, size) {
  const fx = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const fy = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  return [Math.round(fx * size.w), Math.round(fy * size.h)];
}

/** The nodes worth drawing: the ones a person can press or read. A zero-size node is neither. */
export function stillBoxes(nodes) {
  return nodes.filter((n) => n.x2 > n.x1 && n.y2 > n.y1 && (n.clickable || n.text || n.desc));
}

/**
 * The size of the screen being shown — the picture's own, once there is one, because it follows the
 * device's orientation and the profile's numbers do not.
 */
function stillSize(device) {
  const s = state.still;
  if (s.w && s.h) return { w: s.w, h: s.h };
  return { w: device?.screen?.width || 1080, h: device?.screen?.height || 2400 };
}

/**
 * Is this picture blank — the FLAG_SECURE case?
 *
 * The middle of the frame only: the status bar is a system window and survives a secure app's
 * capture, so the top would always look like content. A canvas the browser cannot read (a test,
 * a tainted image) answers "not blank", which keeps the picture on screen rather than hiding it.
 */
function looksBlank(img) {
  try {
    const c = document.createElement('canvas');
    c.width = 24; c.height = 40;
    const g = c.getContext('2d');
    g.drawImage(img, 0, img.naturalHeight * 0.15, img.naturalWidth, img.naturalHeight * 0.7, 0, 0, 24, 40);
    const d = g.getImageData(0, 0, 24, 40).data;
    let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = (d[i] + d[i + 1] + d[i + 2]) / 3;
      if (l < lo) lo = l;
      if (l > hi) hi = l;
    }
    return hi - lo < 10;
  } catch {
    return false;
  }
}

/**
 * Read the screen: its picture and its element tree, together.
 *
 * ONE AT A TIME, and a request made while one is in flight runs once after it rather than being
 * dropped — three quick taps must end on a picture of the screen after the third. The picture is
 * taken silently: this is the screen, not a capture somebody asked to keep.
 */
export async function refreshStill() {
  const live = state.live;
  const s = state.still;
  if (!live) return;
  if (s.loading) { s.again = true; return; }
  s.loading = true;
  s.tried = true;
  s.error = null;
  paintStillStatus();
  const caps = s.caps || [];
  const [shot, dump] = await Promise.allSettled([
    caps.includes('screenshot') ? live.screenshot({ silent: true }) : Promise.resolve(null),
    caps.includes('ui-hierarchy') ? live.uiDump() : Promise.resolve(null),
  ]);
  if (state.live !== live) return;
  if (shot.status === 'fulfilled' && shot.value) {
    s.url = `data:${shot.value.contentType};base64,${shot.value.data}`;
    s.seq += 1;
    s.secure = false;
    s.takenAt = shot.value.takenAt || new Date().toISOString();
  } else if (shot.status === 'rejected') {
    /**
     * A PICTURE THAT COULD NOT BE TAKEN IS NOT KEPT AS IF IT WERE CURRENT.
     *
     * The first version kept the last good one under an error line, and on the OnePlus that showed
     * the screen-lock chooser while the phone was on the PIN screen behind it — a stale screen
     * presented as the live one, which is the lie this view exists not to tell. So the picture goes,
     * and the frame shows the elements, which is what a screen that forbids capture (`refused`) is
     * operated by anyway.
     */
    s.url = null;
    s.seq += 1;
    s.secure = shot.reason?.refused === true;
    s.takenAt = new Date().toISOString();
    if (!s.secure) s.error = shot.reason?.message || 'The device did not answer the screenshot.';
  }
  if (dump.status === 'fulfilled' && dump.value) {
    state.inspect.nodes = parseHierarchy(dump.value.xml);
    state.inspect.at = dump.value.takenAt || new Date().toISOString();
    if (!s.takenAt) s.takenAt = state.inspect.at;
    // The old pick describes the old screen. Keep it only if the same node is still there.
    if (state.inspect.picked) {
      const p = state.inspect.picked;
      state.inspect.picked = state.inspect.nodes.find((n) => n.cls === p.cls && n.x1 === p.x1 && n.y1 === p.y1) || null;
    }
  } else if (dump.status === 'rejected' && !s.error) {
    s.error = dump.reason?.message || 'The device did not answer the inspector.';
  }
  s.loading = false;
  render();
  if (s.again) { s.again = false; void refreshStill(); }
}

/**
 * Ask for a new picture once the screen has had a moment to change — and once more after it has
 * settled. One read at 0.7s caught Chrome's splash screen on the OnePlus: an app that is still
 * launching changes again after the first picture, and the second read is what shows where it
 * landed. A new input cancels both and starts over.
 */
function stillSoon() {
  clearTimeout(state.still.timer);
  clearTimeout(state.still.settle);
  state.still.timer = setTimeout(() => void refreshStill(), STILL_SETTLE_MS);
  state.still.settle = setTimeout(() => void refreshStill(), STILL_SETTLED_MS);
}

/** Send one input to the device, and read the screen again after it. */
function stillAct(msg) {
  if (!state.live?.sendControl(msg)) {
    toast('Not connected', 'The device control channel is not open yet.', 'warn');
    return;
  }
  stillSoon();
}

/**
 * The view, built ONCE per stage and kept — like the video beside it. Rebuilding it on the five-
 * second poll would reload a two-megabyte picture and drop a half-typed line every time.
 */
function ensureStill() {
  const st = state.stage;
  if (st.still) return st.still;
  const img = h('img', { class: 'still-img', alt: 'The device screen', draggable: 'false' });
  const boxes = h('div', { class: 'still-boxes' });
  const taps = h('div', { class: 'still-taps' });
  const surface = h('div', { class: 'still-surface', tabindex: '0' }, img, boxes, taps);
  const status = h('span', { class: 'still-status' });
  const refresh = h('button', { type: 'button', class: 'still-key', title: 'Read the screen again',
    onclick: () => void refreshStill() }, icon('refresh', 14));
  const input = h('input', { class: 'still-input', type: 'text', placeholder: 'Type into the device',
    'aria-label': 'Type into the device', autocomplete: 'off', spellcheck: 'false' });
  const form = h('form', { class: 'still-type', onsubmit: (e) => {
    e.preventDefault();
    if (!input.value) return;
    stillAct({ t: 'text', value: input.value });
    input.value = '';
  } },
    input,
    h('button', { type: 'button', class: 'still-key', title: 'Backspace', text: '⌫', onclick: () => stillAct({ t: 'key', name: 'backspace' }) }),
    h('button', { type: 'button', class: 'still-key', title: 'Enter', onclick: () => stillAct({ t: 'key', name: 'enter' }) }, icon('enter', 14)));
  const root = h('div', { class: 'still' }, surface, h('div', { class: 'still-bar' }, status, refresh), form);

  img.addEventListener('load', () => {
    state.still.w = img.naturalWidth;
    state.still.h = img.naturalHeight;
    state.still.secure = looksBlank(img);
    paintStillBoxes();
    paintStillStatus();
  });

  /**
   * A PRESS IS A TAP AND A DRAG IS A SWIPE, decided on release — the distance is the only honest
   * way to tell them apart, and deciding on press would send a tap at the start of every scroll.
   * While inspecting, a press picks instead and nothing reaches the device: reading a screen for a
   * selector must not be navigating it (the same rule the video follows).
   */
  let down = null;
  surface.addEventListener('pointerdown', (e) => {
    down = { x: e.clientX, y: e.clientY, at: performance.now(), id: e.pointerId };
    surface.setPointerCapture?.(e.pointerId);
    surface.focus();
  });
  surface.addEventListener('pointercancel', () => { down = null; });
  surface.addEventListener('pointerup', (e) => {
    if (!down || e.pointerId !== down.id) return;
    const from = down;
    down = null;
    const rect = surface.getBoundingClientRect();
    const size = stillSize(state.still.device);
    const [x1, y1] = stillPoint(rect, from.x, from.y, size);
    if (state.inspect.on) { inspectPick(x1, y1); return; }
    const dot = h('span', { class: 'tap-ripple' });
    dot.style.left = `${from.x - rect.left}px`;
    dot.style.top = `${from.y - rect.top}px`;
    taps.append(dot);
    setTimeout(() => dot.remove(), 600);
    if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > 16) {
      const [x2, y2] = stillPoint(rect, e.clientX, e.clientY, size);
      const durationMs = Math.max(120, Math.min(1500, Math.round(performance.now() - from.at)));
      stillAct({ t: 'swipe', x1, y1, x2, y2, durationMs });
    } else {
      stillAct({ t: 'tap', x: x1, y: y1 });
    }
  });

  st.still = { root, img, boxes, taps, status, input };
  return st.still;
}

/** What the bar says about the picture: how old, refreshing, or why it failed. */
function paintStillStatus() {
  const v = state.stage?.still;
  if (!v) return;
  const s = state.still;
  v.status.textContent = s.loading
    ? 'Reading the screen…'
    : s.error
      ? s.error
      : s.secure
        ? 'This app hides its screen from capture — operate it by its elements'
        : s.takenAt
          ? `Screen as of ${when(s.takenAt).split(', ').pop()} — it is read again after each action`
          : 'Reading the screen…';
  v.root.dataset.state = s.error ? 'error' : s.loading ? 'loading' : 'ready';
}

/**
 * The element tree, over the picture.
 *
 * ALWAYS where the picture cannot be trusted — none yet, or a secure app's blank one — because
 * then the boxes, with their labels, ARE the screen. Over a real picture they appear only while
 * inspecting, so an ordinary screen is not drawn over: the standing rule that nothing covers the
 * device has one exception, and it is a mode you turned on.
 */
function paintStillBoxes() {
  const v = state.stage?.still;
  if (!v) return;
  const s = state.still;
  const size = stillSize(s.device);
  const blind = s.secure || !s.url;
  const picked = state.inspect.on ? state.inspect.picked : null;
  const list = blind || state.inspect.on ? stillBoxes(state.inspect.nodes) : [];
  if (picked && !list.includes(picked)) list.push(picked);
  const pct = (n) => `${(n * 100).toFixed(3)}%`;
  v.boxes.replaceChildren(...list.map((n) => {
    const box = h('div', { class: `still-box${n.clickable ? ' is-clickable' : ''}${n === picked ? ' is-picked' : ''}` },
      blind && (n.text || n.desc) ? h('span', { class: 'still-label', text: n.text || n.desc }) : null);
    Object.assign(box.style, {
      left: pct(n.x1 / size.w), top: pct(n.y1 / size.h),
      width: pct((n.x2 - n.x1) / size.w), height: pct((n.y2 - n.y1) / size.h),
    });
    return box;
  }));
  v.root.dataset.blind = blind ? 'yes' : 'no';
}

/** Bring the view up to date with state, and read the screen the first time it is shown. */
function paintStill(device, caps) {
  const v = ensureStill();
  const s = state.still;
  s.caps = caps;
  s.device = device;
  if (s.url && v.img.dataset.seq !== String(s.seq)) {
    v.img.src = s.url;
    v.img.dataset.seq = String(s.seq);
  }
  v.img.hidden = !s.url;
  v.root.dataset.inspect = state.inspect.on ? 'on' : 'off';
  paintStillBoxes();
  paintStillStatus();
  // ONCE. Keyed on having tried, not on having an answer: a read that came back with nothing would
  // otherwise start another on the render it caused, and that one another — found by a test that
  // never finished.
  if (!s.tried) void refreshStill();
  return v.root;
}

const QUALITY = {
  stable:  { label: 'stable',  tone: 'ok' },
  ok:      { label: 'usable',  tone: 'warn plain' },
  brittle: { label: 'brittle', tone: 'bad' },
};

function copyRow(text, label) {
  return h('div', { class: 'insp-copy' },
    h('code', { class: 'insp-val', text }),
    btn('Copy', 'tiny ghost', async () => {
      try { await navigator.clipboard.writeText(text); toast('Copied', label || text); }
      catch { toast('Could not copy', 'Select the text and copy it manually.', 'bad'); }
    }),
  );
}

/**
 * The inspector panel.
 *
 * Deliberately NOT a tree view. The question is "what is under my finger and how do I name it in a
 * test", which is a hit test and a selector — a scrolling tree of every node is what inspectors add
 * and nobody reads. Tap the thing; get the handle.
 */
function inspectorCard(caps) {
  if (!caps.includes('ui-hierarchy')) return null;
  if (!state.inspect.on) return null;
  const { picked, nodes, loading, error, at } = state.inspect;

  const head = h('div', { class: 'row tight' },
    h('span', { class: 'caption', text: loading ? 'reading…' : `${nodes.length} elements` }),
    btn('Re-read', 'tiny ghost', () => void refreshHierarchy(), { disabled: loading }),
  );

  if (error) {
    return card('Inspector', { aside: head },
      h('p', { class: 'help', text: error }),
      h('p', { class: 'caption mt-sm', text: 'Re-read once the screen settles, or end any Appium session driving this device.' }));
  }
  if (!picked) {
    return card('Inspector', { aside: head },
      h('p', { class: 'help', text: loading ? 'Reading the screen…' : 'Tap anything on the device to inspect it. Taps select while the inspector is on — nothing reaches the app.' }),
      at && !loading ? h('p', { class: 'caption mt-sm', text: `Snapshot taken ${ago(at)}. Re-read after the screen changes.` }) : null,
    );
  }

  const attr = (k, v) => (v ? h('div', { class: 'row between insp-attr' },
    h('span', { class: 'caption', text: k }),
    h('span', { class: 'mono insp-attrv', text: v })) : null);

  const sels = selectorsFor(picked, nodes);
  return card('Inspector', { aside: head },
    h('div', { class: 'insp-head' },
      h('span', { class: 'insp-cls mono', text: picked.cls }),
      picked.clickable ? pill('clickable', 'ok', { dot: false }) : null,
      picked.scrollable ? pill('scrollable', 'warn plain', { dot: false }) : null,
      picked.enabled ? null : pill('disabled', 'bad', { dot: false }),
    ),
    h('div', { class: 'insp-attrs' },
      attr('text', picked.text),
      attr('content-desc', picked.desc),
      attr('resource-id', picked.id),
      attr('bounds', `${picked.x1},${picked.y1} → ${picked.x2},${picked.y2}`),
    ),
    h('p', { class: 'micro mt-md', text: 'SELECTORS — best first' }),
    sels.length
      ? h('div', { class: 'stack tight' }, sels.map((sel) => {
          const q = QUALITY[sel.quality] || QUALITY.ok;
          return h('div', { class: 'insp-sel' },
            h('div', { class: 'row tight' },
              h('span', { class: 'micro', text: sel.strategy }),
              pill(q.label, q.tone, { dot: false }),
            ),
            copyRow(sel.value, sel.strategy),
            sel.note ? h('p', { class: 'caption', text: sel.note }) : null,
          );
        }))
      : h('p', { class: 'help', text: 'This element carries no id, no description and no text, so nothing here would identify it. Pick its parent, or ask for a testTag on it.' }),
  );
}

/* ---------------------------------------------------------------------------- screen: queue */

/** The Queue route, which is the Fleet's `waiting` lens with a page header on it. */
function screenQueue() {
  const waiting = queuedSessions();
  const holding = state.sessions.filter((s) => LIVE_SESSION_STATES.has(s.state) && s.deviceId);
  return [
    pageHead([{ label: 'Operations' }], 'Queue',
      `${holding.length} device${holding.length === 1 ? '' : 's'} held · ${waiting.length} waiting`),
    screenQueueBody(),
  ];
}

function screenQueueBody() {
  const waiting = queuedSessions();
  const holding = state.sessions.filter((s) => LIVE_SESSION_STATES.has(s.state) && s.deviceId);
  const mine = heldSession();

  return [
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        card('Leases', {},
          holding.length
            ? h('div', { class: 'stack' }, holding.map((s) => {
                const isMine = mine?.id === s.id;
                const detail = isMine && state.held?.id === s.id ? state.held : null;
                return h('div', { class: 'inset stack tight' },
                  h('div', { class: 'row between' },
                    h('span', { class: 'row tight' }, h('span', { class: 'dot accent' }),
                      h('span', { class: 'secondary', text: `${s.device || short(s.deviceId)}${isMine ? ' (yours)' : ''}` })),
                    ticker('since', s.startedAt || s.createdAt, { prefix: 'held ', cls: 'caption' }),
                  ),
                  h('p', { class: 'caption', text: `Session ${short(s.id)} · ${s.region}` }),
                  detail ? leaseBlock(detail) : h('p', { class: 'caption', text: 'Lease time is only reported for your own session.' }),
                );
              }))
            : empty('Nobody is using the farm right now.', capacityState().sentence),
        ),
        card('Waiting', {},
          waiting.length
            ? h('div', { class: 'stack' }, waiting.map((s, i) => h('div', { class: 'row between' },
                h('div', { class: 'stack tight' },
                  h('span', { class: 'row tight' },
                    h('span', { class: 'dot warn live' }),
                    h('span', { class: 'secondary', text: `#${i + 1} · session ${short(s.id)}` })),
                  h('p', { class: 'caption', text: `Requested ${s.region}` }),
                ),
                ticker('since', s.createdAt, { prefix: 'waiting ', cls: 'secondary' }),
              )))
            : empty('Nobody is waiting.', capacityState().sentence),
          waiting.length
            ? h('p', { class: 'caption mt-md', text: 'No estimated availability is shown: it would need every holder’s remaining lease, and the API reports that only for your own session. A guess dressed as a number is worse than nothing.' })
            : null,
        ),
      ),
      h('div', { class: 'rail' }, activityCard()),
    ),
  ];
}

/* ---------------------------------------------------------------------------- screen: health */

/**
 * WHAT THE FARM LAST CONFIRMED ABOUT THIS DEVICE, AND WHEN — D1, and document 05 §06's per-device
 * line: "MFARM X1 Pro · check passed 4m ago", "SM-S918B · check failed 2d ago".
 *
 * THE WORDS ARE NOT THE DESIGN'S, AND THAT IS THE POINT. "Check passed" would overclaim: this farm
 * runs a health check in exactly one place — `complete_recovery`, when a released quarantine is
 * asked to prove itself (migration 035) — and not on a periodic sweep of healthy devices. What it
 * DOES record for every device is `last_reset_at`, stamped both by that passing check and by a
 * worker confirming a snapshot restore. Both mean the same thing to a reader of this page: the last
 * moment the farm was willing to hand this device to somebody. So the age is the design's, and the
 * verb is the one the farm can stand behind.
 *
 * THE FAILING SIDE IS THE DESIGN'S, VERBATIM, because there it is exactly true: a device carrying
 * `quarantine.source === 'health'` failed a check, and that is what the row says.
 *
 * "No check recorded" is a real answer and not a gap. A device registered and never reset — the
 * handset whose host stopped beating on 2026-08-29 is one — has nothing to report, and saying so is
 * more use than a dash.
 */
function lastCheck(d) {
  if (d.quarantine?.at && d.quarantine.source === 'health') {
    return { text: `check failed ${ago(d.quarantine.at)}`, tone: 'bad' };
  }
  // Quarantined by a host or an operator is not a failed check, and calling it one would send
  // somebody to look at a device that is fine — the same mistake the fleet already had to unlearn.
  if (d.quarantine?.at) {
    return {
      text: `${hostWasStopped(d) ? 'host stopped' : d.quarantine.source === 'host' ? 'host stopped beating' : 'taken out of service'} ${ago(d.quarantine.at)}`,
      tone: 'bad',
    };
  }
  if (d.resetEscalation?.at) {
    return { text: `reset gave up ${ago(d.resetEscalation.at)}`, tone: 'bad' };
  }
  if (d.lastResetAt) return { text: `reset confirmed ${ago(d.lastResetAt)}`, tone: 'ok' };
  return { text: 'no check recorded', tone: '' };
}

/**
 * What this org CONSUMED, as opposed to what the machines cost to leave on.
 *
 * TWO DIFFERENT QUESTIONS ON ONE SCREEN, and the copy has to keep them apart or the page is worse
 * than either alone. Device-seconds are metered per org and are real; host-hours are what the farm
 * bills whether or not anybody allocates anything. On 2026-09-11 those two numbers were twenty
 * hours apart, and a reader who conflated them would have concluded the meter was broken.
 *
 * A BAR PER DAY, drawn in CSS. A month of totals is one number and answers nothing anybody acts on
 * — whether that was a steady drip or one runaway suite on Tuesday is the entire question, and the
 * two are indistinguishable in a sum.
 */
function usageCard() {
  if (!state.usage.loaded) return card('Usage', {}, h('p', { class: 'caption', text: 'Loading…' }));

  const days = state.usage.byDay || [];
  const seconds = Number(state.usage.total?.device_seconds ?? 0);
  if (!days.length) {
    return card('Usage', {},
      empty('Nothing metered in the last 30 days.',
        'Device time is recorded by the worker as sessions run. A farm nobody has used reports none — '
        + 'which is not the same as a farm that was switched off, and the Machines card above is where that shows.'));
  }

  const peak = Math.max(...days.map((d) => d.deviceSeconds), 1);
  return card('Usage', {},
    h('p', { class: 'caption' },
      `${(seconds / 3600).toFixed(1)} device-hours over ${days.length} day${days.length === 1 ? '' : 's'} `
      + 'with any usage. This is time a device was HELD by a session — not time a host was powered on.'),
    /**
     * STYLE AS AN OBJECT, NEVER A STRING — and the first version of this shipped as a string.
     *
     * `h()` writes styles through CSSOM (`Object.assign(n.style, v)`) because the console's CSP is
     * `style-src 'self'` and the style ATTRIBUTE is killed silently. Assigning a STRING to that
     * object writes it character by character, and a real `CSSStyleDeclaration` throws on an
     * indexed write — which took the whole Health screen blank, since one throw inside `render()`
     * produces no tree at all.
     *
     * Everything static is a class (`.usagebars`); only the height is computed, which is the exact
     * division `h()`'s own comment asks for.
     */
    h('div', { class: 'usagebars mt-md' },
      days.map((d) => h('i', {
        // Title rather than an axis: thirty labels under thirty bars is unreadable at this width,
        // and the shape is what the card is for.
        title: `${d.day} · ${(d.deviceSeconds / 3600).toFixed(2)} device-hours`,
        style: { height: `${Math.max(3, Math.round((d.deviceSeconds / peak) * 64))}px` },
      }))),
    h('p', { class: 'caption mt-sm', text: `${days[0].day} → ${days[days.length - 1].day}` }),
  );
}

/* ---------------------------------------------------------------- infrastructure operations */

/**
 * An infrastructure operation, from the button to the answer.
 *
 * ---------------------------------------------------------------- three rules, one function
 *
 * **NOTHING IS OPTIMISTIC.** The console has never reported success before the system did — rule 4
 * of this file — and it matters more here than anywhere: a page that shows a host as drained the
 * instant the button is pressed is a page that will show it as drained when the request failed.
 * The row is refreshed from the server and the toast repeats what the SERVER said happened.
 *
 * **`noop` IS NOT A FAILURE.** Draining an already-drained host produces a calm, neutral toast
 * saying nothing changed. Colouring that red would teach an operator that their second click broke
 * something, and the second click is the one people make when they are unsure the first landed.
 *
 * **`unknown` IS NOT A FAILURE EITHER.** It is amber, and it says so in words: the operation may
 * have happened. That is the whole point of the fifth outcome — see `infra/audit.ts`.
 */
async function runInfraOperation(path, body, { pending, busy }) {
  const key = `infra-op-${path}`;
  toast(pending, 'Waiting for the control plane to confirm.', '', { key });
  /**
   * THE CARD'S CONTROLS ARE REPLACED WHILE THIS IS IN FLIGHT. A start waits up to twenty-five
   * seconds for the provider, and for all of it the card used to keep its Start button — so the
   * person who pressed it, seeing nothing change, pressed it again.
   */
  if (busy) {
    state.infraPending = { ...state.infraPending, [busy.hostId]: busy.label };
    render();
  }
  try {
    const out = await api(path, { method: 'POST', body });
    clearToast(key);
    const tone = out.result === 'succeeded' ? 'ok'
      : out.result === 'failed' ? 'bad'
        : out.result === 'unknown' ? 'warn' : '';
    const title = out.result === 'succeeded' ? 'Done'
      : out.result === 'noop' ? 'Nothing to do'
        : out.result === 'unknown' ? 'Outcome unknown'
          // A cloud start is minutes and the machine is genuinely still moving. Neutral, because it
          // is not news — and named, because "Done" would be a lie and "Failed" a worse one.
          : out.result === 'accepted' ? 'In progress'
            : 'Refused';
    toast(title, out.message, tone);
  } catch (err) {
    clearToast(key);
    /**
     * A REQUEST THAT NEVER GOT AN ANSWER IS NOT A FAILED OPERATION.
     *
     * The control plane writes the audit row BEFORE it dispatches, so an operation whose response
     * was lost may well have happened. Saying "could not drain" would send somebody to press it
     * again; saying what is actually known sends them to the operations log, which can answer.
     */
    toast('The answer did not arrive', `${err.message}. The operation may still have been carried `
      + 'out — check the operations log below before pressing it again.', 'warn');
  }
  // Refreshed BEFORE the pending mark is dropped, so the card goes straight from "Starting…" to
  // whatever the server now says — `starting` included — without flashing the Start button between.
  await refreshInfra().catch(() => {});
  if (busy) {
    const { [busy.hostId]: _done, ...rest } = state.infraPending;
    state.infraPending = rest;
  }
  render();
}

/** What an in-flight operation reads as on the card, by verb. */
const BUSY_LABEL = {
  start: 'Starting…', stop: 'Stopping…', restart: 'Restarting…',
  drain: 'Draining…', resume: 'Resuming…', retire: 'Retiring…',
};

/**
 * THE TWO POWER STATES THAT ARE A MOVEMENT RATHER THAN A PLACE, and what the card says during each.
 *
 * The server derives both from the operations log, so they outlive this browser: a reload, or a
 * second operator, sees the same disabled control. `stopping` exists because a GCE stop keeps
 * beating for about ninety seconds, during which the card used to read RUNNING and offer Stop again.
 */
const TRANSITION = {
  starting: { label: BUSY_LABEL.start,
    title: 'The machine is booting. Its devices return to the pool when its agent reports in — a few minutes.' },
  stopping: { label: BUSY_LABEL.stop,
    title: 'The machine is being powered off. Its devices have already left the pool.' },
};

/**
 * THE IMPACT, STATED BEFORE THE ACT — and computed from the host's own snapshot, so the numbers in
 * the dialog are the numbers on the card behind it.
 *
 * The line about the machine staying powered on is the one that earns this dialog. "Drain" sounds
 * like it saves money and it does not: a drained host is switched on, idle, and billing at exactly
 * the rate it was billing before. An operator who wanted to stop spending and pressed this instead
 * would find out at the end of the month.
 */
function askDrain(host, rate) {
  const reason = h('input', {
    class: 'field', type: 'text', maxlength: '200', autocomplete: 'off',
    placeholder: 'Why, for the log — kernel upgrade, disk cleanup…',
  });
  confirmDialog({
    title: `Drain ${host.hostname}?`,
    lead: 'It stays powered on and keeps its running sessions. No new session will be placed on it '
      + 'until you resume it.',
    removesLabel: 'What happens',
    removes: [
      host.devices.ready
        ? `${host.devices.ready} ready device${host.devices.ready === 1 ? '' : 's'} leave the pool`
        : 'no devices are idle, so none leave the pool',
      /**
       * `?.` for the same reason `host.cost?.` has it. A browser holding a page from before a deploy
       * against a server from after it is an ordinary few seconds in this product's life, and a
       * confirmation dialog that throws is a button that does nothing with no explanation.
       */
      host.sessions?.active
        ? `${host.sessions.active} running session${host.sessions.active === 1 ? ' continues' : 's continue'} untouched`
        : 'no sessions are running on it',
      host.cost?.perHour !== null && host.cost?.perHour !== undefined
        ? `it stays powered on, still costing ${rate?.currency || ''}${host.cost.perHour}/hour`
        : 'it stays powered on and keeps costing money',
    ],
    keeps: 'Nobody is evicted. Each device remembers the state it was in and returns to it when you resume.',
    fields: [h('label', { class: 'stack tight' },
      h('span', { class: 'micro', text: 'Reason (optional)' }), reason)],
    confirm: 'Drain host',
    onConfirm: () => runInfraOperation(
      `/v1/infra/hosts/${encodeURIComponent(host.id)}/drain`,
      { ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) },
      { pending: `Draining ${host.hostname}…`, busy: { hostId: host.id, label: BUSY_LABEL.drain } },
    ),
  });
}

/**
 * RESUMING IS NOT DESTRUCTIVE, so it does not wear the destructive button.
 *
 * The console reuses `danger-solid` for everything that changes the world, and that is how red
 * stops meaning anything. This adds capacity back; it gets the primary style, and it still asks,
 * because putting a host back into service on a farm somebody drained for a reason is worth one
 * deliberate click.
 */
function askResume(host) {
  confirmDialog({
    title: `Put ${host.hostname} back into service?`,
    lead: host.maintenance?.reason
      ? `It was drained ${ago(host.maintenance.since)} — ${host.maintenance.reason}.`
      : `It was drained ${ago(host.maintenance.since)}.`,
    removesLabel: 'What happens',
    removes: [
      'each withdrawn device returns to the state it was in before the drain',
      'the allocator starts placing new sessions on it again',
      'a device that was quarantined in its own right stays quarantined',
    ],
    confirm: 'Resume host',
    confirmClass: 'primary',
    onConfirm: () => runInfraOperation(
      `/v1/infra/hosts/${encodeURIComponent(host.id)}/resume`, {},
      { pending: `Resuming ${host.hostname}…`, busy: { hostId: host.id, label: BUSY_LABEL.resume } },
    ),
  });
}

/**
 * THE THREE POWER CONFIRMATIONS, and the impact each one has to state.
 *
 * Stopping is the expensive-to-get-wrong one and it gets the longest dialog: a device host is ~95%
 * of this farm's bill and also the thing every running session is on. The dialog names the sessions
 * by count, because "2 sessions will be interrupted" is a decision somebody can make and "this may
 * affect users" is not.
 *
 * STARTING IS ALSO DESTRUCTIVE OF SOMETHING — money — and says so. It is the primary button rather
 * than the red one, because red is for removing things and reusing it here is how red stops meaning
 * anything, but the sentence is explicit about the meter starting.
 */
function askPower(host, verb) {
  const rate = state.infra.data?.cost?.rate;
  const hourly = host.cost?.perHour;
  const money = hourly === null || hourly === undefined
    ? null : `${rate?.currency || ''}${hourly}/hour`;

  const shape = {
    start: {
      title: `Start ${host.hostname}?`,
      lead: 'The machine boots, the agent registers, and its devices cold boot after that — a few '
        + 'minutes before anything is allocatable.',
      removes: [
        money ? `billing starts again at ${money}, from the moment it is running` : 'billing starts again',
        `${host.devices.total} device${host.devices.total === 1 ? '' : 's'} will cold boot`,
      ],
      keeps: 'Nothing is lost by starting it. Stop it again when you are done.',
      confirm: 'Start host',
      confirmClass: 'primary',
    },
    stop: {
      title: `Stop ${host.hostname}?`,
      lead: 'The machine is powered off at the cloud provider. This is the only operation here that '
        + 'actually stops the bill.',
      removes: [
        host.sessions?.active
          ? `${host.sessions.active} running session${host.sessions.active === 1 ? ' is' : 's are'} INTERRUPTED — whoever holds ${host.sessions.active === 1 ? 'it' : 'them'} loses the device mid-test`
          : 'no sessions are running, so nobody is interrupted',
        `${host.devices.total} device${host.devices.total === 1 ? '' : 's'} leave the fleet until it is started again`,
        'anything not already captured on those devices is gone',
      ],
      keeps: money
        ? `It stops costing ${money} the moment it is off.`
        : 'It stops costing money the moment it is off.',
      confirm: 'Stop host',
      confirmClass: 'danger-solid',
    },
    restart: {
      title: `Restart ${host.hostname}?`,
      lead: 'The machine is reset at the cloud provider — the same as holding the power button. It '
        + 'is not a graceful shutdown.',
      removes: [
        host.sessions?.active
          ? `${host.sessions.active} running session${host.sessions.active === 1 ? ' is' : 's are'} INTERRUPTED`
          : 'no sessions are running, so nobody is interrupted',
        'every device on it cold boots again, which takes a few minutes',
        'it keeps billing throughout — a restart saves nothing',
      ],
      keeps: null,
      confirm: 'Restart host',
      confirmClass: 'danger-solid',
    },
  }[verb];

  const reason = h('input', {
    class: 'field', type: 'text', maxlength: '200', autocomplete: 'off',
    placeholder: 'Why, for the log',
  });

  confirmDialog({
    ...shape,
    removesLabel: 'What happens',
    fields: [h('label', { class: 'stack tight' },
      h('span', { class: 'micro', text: 'Reason (optional)' }), reason)],
    onConfirm: () => runInfraOperation(
      `/v1/infra/hosts/${encodeURIComponent(host.id)}/${verb}`,
      { ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) },
      { pending: `Asking the cloud provider to ${verb} ${host.hostname}…`,
        busy: { hostId: host.id, label: BUSY_LABEL[verb] } },
    ),
  });
}

/**
 * RETIRING IS THE ONE OPERATION THAT CHANGES WHAT THE FLEET *IS*, so the dialog says what survives.
 *
 * Everything else here is reversible by pressing the other button. This removes a machine from every
 * answer the product gives about "what do we have" — and the fear that stops somebody pressing it is
 * losing the record. They do not: the cost ledger, the operations log and the device history all
 * key on a host id that still resolves. Saying so is what makes the button usable.
 */
function askRetire(host) {
  const reason = h('input', {
    class: 'field', type: 'text', maxlength: '200', autocomplete: 'off',
    placeholder: 'Why, for the log — decommissioned, was a test machine…',
  });
  confirmDialog({
    title: `Retire ${host.hostname}?`,
    lead: 'It stops being part of the fleet: no health rollup, no alerts, no count in the headline. '
      + 'This is for a machine that is not coming back.',
    removesLabel: 'What happens',
    removes: [
      host.devices.total
        ? `${host.devices.total} device${host.devices.total === 1 ? '' : 's'} go with it`
        : 'it has no devices to remove',
      'it stops raising alerts and stops being counted as down',
      'running the agent on it again brings it straight back',
    ],
    keeps: 'Nothing is deleted. What it cost, what its devices did, and every operation against it '
      + 'stay in the record.',
    fields: [h('label', { class: 'stack tight' },
      h('span', { class: 'micro', text: 'Reason (optional)' }), reason)],
    confirm: 'Retire host',
    onConfirm: () => runInfraOperation(
      `/v1/infra/hosts/${encodeURIComponent(host.id)}/retire`,
      { ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) },
      { pending: `Retiring ${host.hostname}…`, busy: { hostId: host.id, label: BUSY_LABEL.retire } },
    ),
  });
}

/**
 * RESTORE — the undo for a retire, from the place the retire was done.
 *
 * Not a danger dialog: nothing is removed and nothing is switched on. It says the one thing somebody
 * might otherwise expect and not get — putting a machine back in the fleet does not make it answer.
 */
function askRestore(host) {
  confirmDialog({
    title: `Restore ${host.hostname}?`,
    lead: 'It becomes part of the fleet again: counted, watched and alerted on like any other host.',
    removesLabel: 'What happens',
    removes: [
      host.devices
        ? `its ${host.devices} device${host.devices === 1 ? '' : 's'} return to the state ${host.devices === 1 ? 'it was' : 'they were'} in before it was retired`
        : 'it has no devices to return',
      'if its agent is not running it will read as not answering, which is true of it',
    ],
    keeps: 'Nothing else changes. Restoring does not start the machine or its agent.',
    confirm: 'Restore host',
    confirmClass: 'primary',
    onConfirm: () => runInfraOperation(
      `/v1/infra/hosts/${encodeURIComponent(host.id)}/restore`, {},
      { pending: `Restoring ${host.hostname}…` },
    ),
  });
}

/**
 * A retired host, as one line. It is not in the fleet, so it has no card: who retired it, when and
 * why is everything there is to say, and the one thing to do is put it back.
 */
function infraRetiredRow(host, caps) {
  return h('div', { class: 'buildrow' },
    h('span', { class: 'row tight idc' },
      h('span', { class: 'dot' }),
      h('span', { class: 'secondary', text: host.hostname }),
      host.kind === 'enrolled' ? pill('enrolled', '', { dot: false }) : null),
    h('span', { class: 'caption', text: [
      `retired ${ago(host.retiredAt)}${host.retiredBy ? ` by ${host.retiredBy}` : ''}`,
      host.reason || null,
      `${host.devices} device${host.devices === 1 ? '' : 's'}`,
    ].filter(Boolean).join(' · ') }),
    h('span', { class: 'spacer' }),
    // The same capability that offers Retire. A deployment that cannot retire cannot un-retire.
    caps?.retire ? btn('Restore', 'tiny ghost', () => askRestore(host)) : null,
  );
}

/**
 * The controls a host card offers, which is exactly what the SERVER says this deployment can do.
 *
 * `capabilities` is read per operation rather than per page: `drain` being available says nothing
 * about `power`, and a page that drew both on one flag would offer a Stop button the moment drain
 * shipped. The seven times this repo has shipped a control on a false premise were all one flag
 * standing in for another.
 */
function infraHostControls(host, caps) {
  const controls = [];

  /**
   * ONE DISABLED CONTROL WHILE SOMETHING IS ALREADY HAPPENING TO THIS HOST, and nothing else.
   *
   * Two sources, in order: this browser is waiting on an answer (`infraPending`), or the server says
   * a start was accepted and the machine has not beaten since (`power: 'starting'`). The second is
   * what survives a reload and what a second operator sees — without it the card went back to
   * `stopped` the moment the request returned and offered Start again for the minutes the machine
   * spent booting. Stop and Retire are withheld too: stopping a machine mid-boot is a decision for
   * after it has come up, not a button to leave under somebody's cursor.
   */
  const moving = TRANSITION[host.power];
  const busy = state.infraPending?.[host.id] || moving?.label || null;
  if (busy) {
    return h('span', { class: 'row tight' },
      h('button', {
        class: 'btn tiny ghost', type: 'button', disabled: true, 'aria-busy': 'true',
        title: moving?.title || 'Waiting for the control plane to answer.',
      }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), busy));
  }

  /**
   * POWER, and only for a machine this control plane is actually allowed to power.
   *
   * TWO GATES, NOT ONE. `capabilities.power` says the deployment has a credential at all;
   * `host.powerable` says THIS machine is on the allow-list. A page that drew from the first alone
   * would offer Stop on every card and 403 on most, which is the same defect as offering it with no
   * credential — a control on a premise the server has not confirmed.
   */
  if (caps?.power && host.powerable) {
    if (host.power === 'stopped') {
      controls.push(btn('Start', 'tiny primary', () => askPower(host, 'start')));
    } else if (host.power === 'running') {
      controls.push(btn('Restart', 'tiny ghost', () => askPower(host, 'restart')));
      controls.push(btn('Stop', 'tiny ghost danger', () => askPower(host, 'stop')));
    } else {
      /**
       * A MACHINE WE CANNOT SEE IS OFFERED START, AND ONLY START. The risk is not symmetrical and
       * treating it as if it were left the console with a dead end.
       *
       * `power: 'unknown'` means the host has not been heard from and the control plane never marked
       * it DOWN. STOP and RESTART on that are genuinely dangerous: the machine may be perfectly fine
       * and merely partitioned, and both would interrupt whatever it is doing. START is the opposite
       * — it is idempotent at the provider, and the operation answers "already running" and changes
       * nothing if the machine is up.
       *
       * WHAT MADE THIS A DEFECT RATHER THAN A JUDGEMENT CALL. Stopping the real lab from the console
       * on 2026-09-13 left it silent, so the card went to `unknown` — and with no Start button there
       * was no way back to a running farm from the console. A control that works in one direction
       * only is worse than one that does not exist, because it strands whoever used it.
       */
      controls.push(btn('Start', 'tiny primary', () => askPower(host, 'start'), {
        title: 'This control plane cannot tell whether the machine is running — it has not been '
          + 'heard from. Starting it is safe either way: an already-running machine reports that '
          + 'and nothing changes.',
      }));
    }
  }

  /**
   * RETIRE — offered only for a machine that has genuinely gone quiet.
   *
   * The gate is the same one the server enforces, and it is here so nobody has to read a refusal to
   * discover it: retiring is for a host that is not coming back, and a machine that is still
   * reporting would either bounce back on its next registration or be stranded. `unavailable` is
   * exactly "we have not heard from it past the reaper's threshold"; `unknown` is a host that has
   * never reported at all, which is the other shape of the same thing.
   */
  /**
   * A MACHINE THE CLOUD SAYS EXISTS IS NOT GONE — it is off.
   *
   * `host.powerable` means this control plane can start it: it is on the allow-list, the provider
   * knows about it, and Start is one click away on the same card. Offering Retire beside Start is a
   * trap — retiring is for a machine that is NOT COMING BACK, and a stopped VM in your own project
   * is the opposite of that.
   *
   * Found by stopping the lab from the console and watching its card grow both buttons.
   */
  if (caps?.retire && !host.powerable
      && (host.reachability === 'unavailable' || host.reachability === 'unknown')) {
    controls.push(btn('Retire', 'tiny ghost', () => askRetire(host)));
  }

  if (caps?.drain) {
    controls.push(host.maintenance?.drained
      ? btn('Resume', 'tiny primary', () => askResume(host))
      : btn('Drain', 'tiny ghost', () => askDrain(host, state.infra.data?.cost?.rate), {
          // A host nobody can reach is already out of the pool; draining it would replace a
          // quarantine that heals itself with one only a person can lift. The server refuses this
          // and says why — the button is disabled so nobody has to read the refusal to find out.
          disabled: host.reachability === 'unavailable',
          title: host.reachability === 'unavailable'
            ? 'This host is not answering, so its devices have already left the pool.'
            : 'Stop placing new sessions here. Running sessions are untouched.',
        }));
  }
  return controls.length ? h('span', { class: 'row tight' }, controls) : null;
}

/* ---------------------------------------------------------------- the live stream */

/**
 * Hold an event stream open while the Infrastructure page is on screen.
 *
 * WHY THIS EXISTS BESIDE THE POLL RATHER THAN INSTEAD OF IT. The five-second poll is what this
 * console does everywhere and it is a good design — see `startPoll`. One thing about this page is
 * different: an operation has a MOMENT. Somebody presses Drain and watches, and five seconds of
 * nothing is long enough to press it again.
 *
 * SO THE STREAM IS AN ACCELERATOR, NEVER A DEPENDENCY. If it cannot connect, or the browser has no
 * `EventSource`, or a proxy eats it, the page behaves exactly as it did: the poll is still running
 * and still calls `refreshInfra`. Nothing below is allowed to be the only way a number arrives.
 *
 * CLOSED ON NAVIGATION. An event stream left open on a page nobody is looking at is a connection
 * and a recomputed payload every two seconds, forever.
 */
function openInfraStream() {
  if (state.infraStream || typeof EventSource === 'undefined') return;
  let es;
  try {
    es = new EventSource('/v1/infra/stream');
  } catch {
    return; // No stream; the poll carries the page.
  }
  state.infraStream = es;

  es.addEventListener('infra', (ev) => {
    // Only while the page is actually open. A stream that outlived its screen would rebuild a
    // screen that is no longer rendered, and `render()` would draw the Fleet instead.
    if (state.route.name !== 'infra') return;
    try {
      state.infra = {
        data: JSON.parse(ev.data), loaded: true, error: null,
        fetchedAt: Date.now(), loading: false,
      };
    } catch {
      return; // A frame we cannot parse is a frame to ignore, not a page to blank.
    }
    render();
  });

  /**
   * A FAILED STREAM IS NOT AN ERROR ON THE PAGE.
   *
   * `EventSource` reconnects by itself, and the poll is already covering the gap, so surfacing this
   * would be telling somebody about a degradation they cannot act on and are not experiencing.
   * Left to reconnect; the staleness banner is what speaks if the data actually stops arriving.
   */
  es.addEventListener('error', () => { /* EventSource retries on its own. */ });
}

function closeInfraStream() {
  try { state.infraStream?.close(); } catch { /* already gone */ }
  state.infraStream = null;
}

/* ---------------------------------------------------------------------------- infrastructure */

/**
 * The Infrastructure Operations Center — ADR-0038.
 *
 * ---------------------------------------------------------------- what this screen is NOT
 *
 * It is not the top bar moved to a new URL. The segment it replaces said "2 hosts up 20h · ~₹410",
 * which is one fact about the machines: you could learn that something was costing money and not
 * which host, since when, whether anything was using it, or how to stop it. Every reading of it
 * ended in a terminal.
 *
 * ---------------------------------------------------------------- the rule every panel obeys
 *
 * **NOTHING HERE SAYS "HEALTHY" WHEN IT MEANS "WE HAVE NOT HEARD."**
 *
 * The server sends four values — live, stale, unavailable, unknown — and this screen renders four,
 * never two. A stale number is SHOWN, greyed, with how old it is; a missing one says so in words.
 * Migration 044 needed a paragraph to explain that all five host gauges read green on a machine
 * whose disk filled an hour after it stopped reporting, and this is where that paragraph becomes
 * pixels.
 *
 * The same rule governs the controls: the server sends a `capabilities` block and this file draws
 * from it. A Stop button on a deployment with no cloud driver would be a control on a false
 * premise, which is the shape this repo has shipped seven times.
 */

/** The four freshness values, as a tone and a word. `unknown` is never green. */
const FRESHNESS = {
  live:        { tone: 'ok',   label: 'live',        note: 'measured within the last few seconds' },
  stale:       { tone: 'warn', label: 'stale',       note: 'real, and older than it should be' },
  unavailable: { tone: 'bad',  label: 'unavailable', note: 'we asked and could not reach it' },
  unknown:     { tone: '',     label: 'unknown',     note: 'it has never reported this' },
};

const HEALTH_TONE = { healthy: 'ok', degraded: 'warn', down: 'bad', unknown: '', off: '', maintenance: 'accent', starting: 'accent' };
/**
 * `off` in words. A farm put away between sessions is the normal state — it used to read "Infrastructure
 * down" in red (2026-09-26). Neutral, not green: nothing is serving, and nothing is wrong either.
 */
const HEALTH_WORD = { off: 'switched off', maintenance: 'under maintenance' };

/** Money, with the farm's own currency and no decimals. Null renders as a dash, never as zero. */
function cost(value, rate) {
  if (value === null || value === undefined) return '—';
  return `${rate?.currency || ''}${Math.round(value).toLocaleString()}`;
}

/** A percentage bar. `null` draws an empty track and says so, rather than drawing 0%. */
function meter(pct, tone) {
  return h('span', { class: 'meter', title: pct === null ? 'not measured' : `${pct}%` },
    // An OBJECT, never a style string. The CSP is `style-src 'self'` with no `'unsafe-inline'`, so
    // `setAttribute('style', …)` parses and computes to nothing — silently. `h()` refuses the string
    // form for that reason; see its comment.
    h('i', { class: tone || '', style: { width: `${pct === null ? 0 : Math.min(100, Math.max(0, pct))}%` } }));
}

/**
 * A gauge with its number, its bar, and — where the reading is not current — its age.
 *
 * THE AGE IS PART OF THE VALUE, not a tooltip. A disk reading with no "as of" is indistinguishable
 * from a current one, which is the whole defect migration 044 documented.
 */
function gauge(label, pct, text, status, ageSeconds) {
  const stale = status !== 'live';
  const tone = pct === null ? '' : pct >= 90 ? 'bad' : pct >= 80 ? 'warn' : 'ok';
  return h('div', { class: `gauge${stale ? ' is-stale' : ''}` },
    h('p', { class: 'micro', text: label }),
    h('p', { class: 'row tight' },
      h('span', { class: 'val', text: text }),
      stale && status !== 'unknown' && ageSeconds !== null
        ? h('span', { class: 'caption', text: `as of ${compactDuration(ageSeconds)} ago` })
        : stale ? h('span', { class: 'caption', text: FRESHNESS[status]?.label || 'unknown' }) : null),
    meter(pct, stale ? '' : tone),
  );
}

/** The one-line answer at the top of the page, worst true thing first. */
function infraHeadline(data) {
  if (!data) return 'Loading the machines…';
  const running = (data.hosts || []).filter((h) => h.power === 'running');
  const bad = (data.health?.components || []).filter((c) => c.status === 'down' || c.status === 'degraded');
  const money = data.cost?.runningPerHour;
  const spend = running.length && money !== null && money !== undefined
    ? `, burning ~${cost(money, data.cost.rate)}/hour`
    : '';
  if (bad.length) {
    /**
     * "A, B and C", not "A and B and C". Three degraded components is exactly when somebody is
     * reading this line under pressure, and that is the worst moment to make them parse a sentence
     * that reads like a child wrote it.
     */
    const names = bad.map((c) => c.label);
    const list = names.length === 1 ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    return `${list} ${bad.length === 1 ? 'is' : 'are'} ${data.health.overall}. `
      + `${running.length} of ${data.hosts.length} hosts powered on${spend}.`;
  }
  /**
   * DRAINED IS SAID AS DRAINED (#345), not as "Everything reporting" over a farm that will allocate
   * nothing. Names the hosts, because the fix is a Resume on one of them.
   */
  if ((data.health?.components || []).some((c) => c.status === 'maintenance')) {
    const drained = (data.hosts || []).filter((h) => h.maintenance?.drained).map((h) => h.hostname);
    const names = drained.length > 1 ? `${drained.slice(0, -1).join(', ')} and ${drained.at(-1)}` : drained[0] || 'A host';
    return `${names} ${drained.length > 1 ? 'are' : 'is'} drained for maintenance, so nothing new is allocated there. `
      + `${running.length} of ${data.hosts.length} hosts powered on${spend}.`;
  }
  if (!running.length) {
    const n = data.hosts.length;
    /**
     * NOT WHILE ONE IS STILL ON ITS WAY (#345). A host stopping or starting is not off, and "nothing
     * is costing compute" over a machine the provider is still powering down was untrue.
     */
    const moving = (data.hosts || []).filter((h) => TRANSITION[h.power]);
    if (moving.length) {
      const says = moving.map((h) => `${h.hostname} is ${h.power === 'starting' ? 'starting' : 'being powered off'}`);
      return `${says.join('; ')}. ${moving.length < n ? 'Nothing else is powered on.' : ''}`.trim();
    }
    return `Nothing is powered on, so nothing is costing compute. ${n} host${n === 1 ? '' : 's'} known to the farm.`;
  }
  return `${running.length} of ${data.hosts.length} hosts powered on${spend}. Everything reporting.`;
}

/**
 * The banner that appears when the page cannot trust itself.
 *
 * TWO DIFFERENT FAILURES, SAID DIFFERENTLY. A failed fetch means the numbers below are the last ones
 * we had; a payload that is simply old means the poll is behind. Collapsing them would leave an
 * operator unable to tell "the control plane is not answering" from "my tab was asleep".
 */
/** The test `infraStaleness` draws its banner on, shared with `pollSignature` so they cannot disagree. */
function infraIsStale(data) {
  return Boolean(data) && (Date.now() - new Date(data.generatedAt).getTime()) / 1000 >= 30;
}

function infraStaleness() {
  const { error, fetchedAt, data } = state.infra;
  if (error) {
    return card(null, { class: 'gate' },
      h('p', { class: 'card-title', text: 'These numbers are not current' }),
      h('p', { class: 'help', text: data
        ? `The control plane did not answer: ${error}. Everything below was last true ${ago(new Date(fetchedAt).toISOString())}.`
        : `The control plane did not answer: ${error}.` }),
    );
  }
  if (!data) return null;
  const age = (Date.now() - new Date(data.generatedAt).getTime()) / 1000;
  if (!infraIsStale(data)) return null;
  return card(null, { class: 'gate waiting' },
    h('p', { class: 'card-title', text: 'This page has stopped refreshing' }),
    h('p', { class: 'help', text: `The last answer was ${compactDuration(Math.round(age))} ago. `
      + 'A background tab stops polling on purpose; bring this one to the front and it resumes.' }),
  );
}

/* ------------------------------------------------------------------ overview */

/**
 * The six lights, each with the sentence that earned it.
 *
 * EVERY COMPONENT SHOWS ITS EVIDENCE, INCLUDING THE GREEN ONES. A dashboard whose healthy state is
 * a word with nothing behind it teaches its reader that the word is decoration — and then the word
 * does not work on the day it turns amber. The server sends a `detail` for every status and this
 * renders all of them.
 */
function infraHealthBoard(data) {
  const overall = data.health?.overall || 'unknown';
  const comps = data.health?.components || [];
  return card(null, { class: `healthboard ${HEALTH_TONE[overall] ? `hb-${HEALTH_TONE[overall]}` : ''}` },
    h('div', { class: 'row tight' },
      h('span', { class: `dot ${HEALTH_TONE[overall]} live`.trim() }),
      h('h2', { class: 'page-title', text: `Infrastructure ${HEALTH_WORD[overall] || overall}` }),
      h('span', { class: 'spacer' }),
      h('span', { class: 'caption', text: `as of ${ago(data.generatedAt)}` }),
    ),
    h('div', { class: 'hb-grid' }, comps.map((c) =>
      h('div', { class: `hb-item ${HEALTH_TONE[c.status] || ''}`.trim() },
        h('p', { class: 'row tight' },
          h('span', { class: `dot ${HEALTH_TONE[c.status] || ''}`.trim() }),
          h('strong', { text: c.label }),
          h('span', { class: 'spacer' }),
          h('span', { class: 'micro', text: HEALTH_WORD[c.status] || c.status }),
        ),
        h('p', { class: 'caption', text: c.detail }),
      ))),
  );
}

/** Everything a host is currently complaining about, fleet-wide, worst first. */
function infraAlerts(data) {
  const rows = [];
  for (const host of data.hosts || []) {
    for (const a of host.alerts || []) rows.push({ host, ...a });
  }
  rows.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
  if (!rows.length) {
    const off = (data.hosts || []).filter((h) => h.power === 'stopped').length;
    return card('Alerts', {},
      empty('Nothing is complaining.', off
        // It used to say every host was beating while one was switched off.
        ? `${off === 1 ? 'The switched-off host is' : `${off} switched-off hosts are`} not expected to report. `
          + 'Start one from Hosts when you need its devices.'
        : 'Every host is beating, reporting and within its thresholds.'));
  }
  return card('Alerts', {},
    h('div', { class: 'stack mt-md' }, rows.map((r) =>
      h('div', { class: 'inset stack tight' },
        h('p', { class: 'row tight' },
          pill(r.severity, r.severity === 'critical' ? 'bad' : 'warn', { dot: true }),
          h('button', {
            class: 'link', type: 'button', text: r.host.hostname,
            onclick: () => go('#/infra/hosts'),
          }),
          /**
           * THE ALERT CARRIES THE POWER CONTROL ITS HOST CARD HAS — the same function, so the busy
           * state and the gates are identical. "No heartbeat for 10 hours" was plain text, and the
           * Start button that answers it lived on another tab (2026-09-15 walkthrough). Only on the
           * alerts a start answers; a full disk is not fixed by powering anything.
           */
          (r.code === 'host-silent' || r.code === 'host-starting') && r.host.power !== 'running'
            ? [h('span', { class: 'spacer' }),
              infraHostControls(r.host, { ...data.capabilities, drain: false, retire: false })]
            : null,
        ),
        h('p', { class: 'caption', text: r.message }),
      ))));
}

/**
 * The Hosts powered on tile's tone and caption, as `[tone, note]`.
 *
 * NOT "NOTHING IS COSTING MONEY" OVER A MACHINE STARTING OR STOPPING (#345). The count is of hosts
 * whose agent answers, and a host booting or powering down has none, so the tile said nothing was
 * costing money beside a Start dialog that had just said "billing starts again". Seen on the farm.
 */
export function poweredOnTone(hosts) {
  const list = hosts || [];
  if (list.some((h) => h.power === 'running')) return ['warn', 'Billed while on, allocated or not'];
  if (list.some((h) => h.power === 'starting')) return ['warn', 'Starting: billed from the moment it boots'];
  if (list.some((h) => h.power === 'stopping')) return ['warn', 'Being powered off: billed until it is off'];
  return ['ok', 'Nothing is costing money'];
}

/**
 * The Devices available tile's tone and caption, as `[tone, note]`.
 *
 * RED ONLY WHEN NOTHING IS FREE AND NOBODY CHOSE THAT (#345). The tile was red whenever no device was
 * ready, so it sat red beside "Infrastructure switched off", "under maintenance" and a host that was
 * starting: a choice reported as a fault, the same complaint the page's headline had. Those three
 * borrow the Device farm light's tone and say why; a farm that is merely full is amber, because the
 * next caller waits rather than fails.
 */
export function devicesAvailableTone(devices, health) {
  const ready = devices?.ready ?? 0;
  const inUse = devices?.allocated ?? 0;
  if (ready) return ['ok', `${inUse} in use`];
  const status = (health?.components || []).find((c) => c.id === 'devices')?.status;
  const why = { off: 'Their hosts are switched off', maintenance: 'Their host is drained', starting: 'Their host is starting' };
  if (why[status]) return [HEALTH_TONE[status], why[status]];
  return inUse ? ['warn', `All ${inUse} in use`] : ['bad', '0 in use'];
}

function infraOverview(data) {
  const running = (data.hosts || []).filter((h) => h.power === 'running');
  const f = data.fleet || {};
  const c = data.cost || {};

  /** A stat tile. The bad-news border only when the news is actually bad — see `screenHealth`. */
  const stat = (label, value, tone, note) => card(null, {
    class: `stat stack tight${tone === 'bad' ? ' stat-bad' : ''}`,
  },
    h('p', { class: 'micro', text: label }),
    h('p', { class: 'row tight' }, h('span', { class: `dot ${tone || ''}`.trim() }), h('span', { class: 'val', text: value })),
    h('p', { class: 'caption', text: note }),
  );

  return [
    infraHealthBoard(data),
    h('div', { class: 'statgrid mb-gap mt-md' },
      stat('Hosts powered on', `${running.length}/${(data.hosts || []).length}`,
        ...poweredOnTone(data.hosts)),
      stat('Devices available', `${f.devices?.ready ?? 0}/${f.devices?.total ?? 0}`,
        ...devicesAvailableTone(f.devices, data.health)),
      stat('Sessions active', String(f.sessions?.active ?? 0), f.sessions?.active ? 'accent' : '',
        f.sessions?.queued ? `${f.sessions.queued} waiting` : 'Nobody waiting'),
      stat('Infrastructure load', f.loadPct === null || f.loadPct === undefined ? '—' : `${f.loadPct}%`,
        (f.loadPct ?? 0) > 85 ? 'warn' : '', 'Allocated over usable capacity'),
      stat('Today', cost(c.today, c.rate), '', 'Powered time, every host'),
      stat('This month', cost(c.monthToDate, c.rate), '',
        `~${cost(c.estimatedMonth?.value, c.rate)} projected`),
    ),
    h('div', { class: 'split' },
      h('div', { class: 'content' }, infraAlerts(data), infraEventList((data.events || []).slice(0, 12), 'Recent events')),
      h('div', { class: 'rail' },
        card('The control plane', {},
          h('p', { class: 'caption' },
            'This console and the API you are reading it through. It is infrastructure too, and it '
            + 'is the one machine the page cannot report as stopped — if it were, nothing would be '
            + 'answering.'),
          kv([
            ['Build', data.controlPlane?.shortSha || '—', true],
            ['Up', data.controlPlane?.uptimeSeconds ? compactDuration(data.controlPlane.uptimeSeconds) : '—'],
            ['Database', data.controlPlane?.dbLatencyMs === null ? 'not answering' : `${data.controlPlane.dbLatencyMs}ms`],
          ]),
        ),
        infraCapabilityCard(data),
      ),
    ),
  ];
}

/**
 * WHAT THIS CONSOLE CAN AND CANNOT DO TO THE FARM, in words, from the server's own answer.
 *
 * The design's instinct is to hide this. It is here because the alternative is an operator
 * discovering the boundary by pressing something during an incident, and because a page that claims
 * to be an operations centre owes its reader an honest account of where it stops.
 */
function infraCapabilityCard(data) {
  const caps = data.capabilities || {};
  /**
   * A GRID, NOT A `.row`. These sentences wrap, and `.row` is a wrapping flex container — so the
   * dot stayed on one line and the whole sentence dropped to the next, leaving an orphaned bullet
   * above every paragraph. Two columns keeps the marker beside the first line of its own text.
   */
  const line = (ok, yes, no) => h('p', { class: 'canline' },
    h('span', { class: `dot ${ok ? 'ok' : ''}`.trim() }),
    h('span', { class: 'caption', text: ok ? yes : no }));
  /**
   * POWER CONFIGURED AND MATCHING NOTHING — the silent failure this page exists to prevent, in its
   * own back yard.
   *
   * A worker registers under whatever `hostname` its machine reports, and on GCE that is the
   * internal FQDN rather than the instance name. An operator who follows the runbook and writes
   * `mfarm-lab` gets an allow-list matching no host: no error, no log line, no button, and nothing
   * anywhere to say why. Found on the real farm, where the device host registers as
   * `mfarm-lab.asia-south1-c.c.mfarm-lab.internal`.
   *
   * Matching the names loosely would "fix" this and destroy the boundary — a worker registering as
   * `mfarm-cp.anything` would then match `mfarm-cp`. So the match stays EXACT and the mismatch is
   * reported, with the names the fleet actually registered under.
   */
  const hosts = data.hosts || [];
  const powerMismatch = Boolean(caps.power) && hosts.length > 0
    && !hosts.some((host) => host.powerable);

  return card('What this page can do', {},
    line(caps.drain,
      'Drain a host for maintenance, and resume it.',
      'Draining a host is not wired up yet — the database has both halves and no endpoint reaches them.'),
    line(caps.services,
      'Restart the worker agent and its services.',
      'Restarting a service still needs SSH.'),
    line(caps.power && !powerMismatch,
      'Start and stop device hosts.',
      powerMismatch
        ? 'Power is configured and matches none of this farm’s hosts. MFARM_POWER_INSTANCES is keyed '
          + 'on the name a worker REGISTERS under, which on GCE is the internal FQDN rather than the '
          + `instance name — here: ${hosts.map((host) => host.hostname).join(', ')}`
        : 'Power is still deploy/farm-online.sh from a laptop: the control plane VM holds no compute permission and its OAuth scopes carry none either.'),
    h('p', { class: 'caption mt-md' },
      'There is deliberately no terminal here and there never will be. Operations are named, '
      + 'validated on the server, and written to the log before they are attempted.'),
  );
}

/* ------------------------------------------------------------------ hosts */

/**
 * WHEN THIS HOST SWITCHES ITSELF OFF, OR WHAT IS KEEPING IT ON (ADR-0054).
 *
 * On the card a person looks at before they walk away, because a machine that stops on its own is
 * only safe if nobody is surprised by it: the time is the server's, from the same reading the idle
 * stop acts on, so this line cannot promise a time the farm would not keep. Nothing is drawn for a
 * machine that is not running, or one the idle stop never touches (`autoStop` is null).
 */
function autoStopLine(host) {
  const a = host.autoStop;
  if (!a || host.power !== 'running') return null;
  if (a.heldBy) {
    return h('p', { class: 'caption', text: `Stays on while ${a.heldBy}. `
      + `After ${a.afterMinutes} minutes with nothing to do, it stops itself.` });
  }
  if (!a.at) return null;
  const at = new Date(a.at);
  const left = at.getTime() - Date.now();
  return h('p', { class: 'caption', text: left > 0
    ? `Idle. Stops itself at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} `
      + `(in ${compactDuration(left / 1000)}) unless something uses it.`
    : `Idle for over ${a.afterMinutes} minutes, so it is stopping itself.` });
}

function infraHostCard(host, rate) {
  const fresh = FRESHNESS[host.reachability] || FRESHNESS.unknown;
  const m = host.machine || {};
  const powerTone = host.power === 'running' ? 'warn'
    : TRANSITION[host.power] ? 'accent'
      : host.power === 'stopped' ? '' : 'bad';

  return card(null, { class: 'inhost' },
    h('div', { class: 'row tight' },
      h('span', { class: `dot ${fresh.tone} ${host.reachability === 'live' ? 'live' : ''}`.trim() }),
      h('h2', { class: 'card-title', text: host.hostname }),
      pill(host.power, powerTone, { dot: false }),
      // The control plane's own state machine, beside the derived one. They disagree usefully: a
      // drained host is RUNNING and QUARANTINED at the same time, and hiding either half would hide
      // the expensive one.
      // "drained", the word on the button and in the dialog, for a quarantine an operator chose (#345).
      host.state !== 'UP'
        ? pill(host.maintenance?.drained ? 'drained' : host.state.toLowerCase(),
          host.maintenance?.drained ? 'accent' : host.state === 'QUARANTINED' ? 'warn' : '', { dot: false })
        : null,
      h('span', { class: 'spacer' }),
      h('span', { class: 'caption', text: host.region }),
      infraHostControls(host, state.infra.data?.capabilities),
    ),

    h('p', { class: 'caption' }, [
      host.uptimeSeconds !== null ? `up ${compactDuration(host.uptimeSeconds)}` : null,
      host.heartbeatAgeSeconds === null ? 'never beat'
        : `beat ${compactDuration(host.heartbeatAgeSeconds)} ago`,
      host.tunnelConnected ? 'tunnel connected' : 'no tunnel',
      host.specs?.cores ? `${host.specs.cores} cores` : null,
      host.specs?.memoryMb ? `${Math.round(host.specs.memoryMb / 1024)} GB` : null,
      `protocol v${host.protocolVersion}`,
    ].filter(Boolean).join(' · ')),
    autoStopLine(host),

    /**
     * THE GAUGES, AND THE ONE SENTENCE THAT MAKES THEM SAFE TO READ.
     *
     * When the collector is stale the whole block is greyed and each number carries its age. It is
     * not hidden: hiding a number is its own kind of lie, and "the disk was 97% full an hour ago"
     * is worth knowing. It simply must not look like now.
     */
    m.status === 'unknown'
      ? h('p', { class: 'caption mt-md', text: 'This host has never reported disk, load or memory.' })
      : h('div', { class: `gaugegrid mt-md${m.status !== 'live' ? ' is-stale' : ''}` },
          gauge('Disk', m.diskUsedPct,
            m.diskUsedPct === null ? '—' : `${m.diskUsedPct}%`, m.status, m.ageSeconds),
          gauge('Memory', m.memUsedPct,
            m.memUsedPct === null ? '—' : `${m.memUsedPct}%`, m.status, m.ageSeconds),
          gauge('Load', m.loadPerCore === null ? null : Math.min(100, m.loadPerCore * 50),
            m.load1 === null ? '—' : `${m.load1.toFixed(2)}${m.loadPerCore ? ` (${m.loadPerCore}/core)` : ''}`,
            m.status, m.ageSeconds),
          gauge('Devices in use', host.devices.total
            ? Math.round((host.devices.allocated / host.devices.total) * 100) : null,
            `${host.devices.allocated}/${host.devices.total}`, 'live', null),
        ),

    h('div', { class: 'row tight mt-md' },
      h('span', { class: 'caption', text: 'Cost' }),
      h('span', { class: 'caption', text: `${cost(host.cost?.sinceUp, rate)} since it came up` }),
      h('span', { class: 'caption', text: `${cost(host.cost?.today, rate)} today` }),
      h('span', { class: 'caption', text: `${cost(host.cost?.monthToDate, rate)} this month` }),
      /**
       * THE NUMBER AND WHY IT IS THAT NUMBER. `0% used` reads as an accusation, and on a day when
       * nobody ran a suite it is not one — the machine did exactly what was asked of it. The two
       * cases have different fixes ("stop the machine" against "look at the suite"), so the basis is
       * on the row rather than left to be inferred.
       */
      host.utilisationPct !== null
        ? h('span', {
            class: `caption${host.utilisationPct < 5 ? ' warn-text' : ''}`,
            title: host.utilisationBasis || null,
            text: `${host.utilisationPct}% used`,
          })
        : h('span', { class: 'caption', title: host.utilisationBasis || null, text: 'not used today' }),
    ),

    host.maintenance?.drained
      ? h('p', { class: 'caption warn-text mt-md', text:
          `Drained ${ago(host.maintenance.since)}${host.maintenance.reason ? ` — ${host.maintenance.reason}` : ''}. `
          + 'It is powered on and no new session will be placed on it.' })
      : null,

    (host.alerts || []).length
      ? h('div', { class: 'stack tight mt-md' }, host.alerts.map((a) =>
          h('p', { class: `caption ${a.severity === 'critical' ? 'bad-text' : 'warn-text'}`, text: a.message })))
      : null,
  );
}

/**
 * A machine an org enrolled itself — a laptop sharing its phones (D73, ADR-0050).
 *
 * NOT A HOST CARD WITH THE COST GREYED OUT. Every part of that card is about a machine the farm
 * rents: its power, what it has cost, how much of it was used, how full its disk is. None of those
 * is a question anybody here is asking of somebody else's computer, and drawing them as dashes
 * would still say "this is one of our hosts, with data missing". So this says the four things an
 * operator does want: whose it is, whether it is connected, what it carries, and what is on it.
 *
 * It keeps Drain and Retire, through the same control the host card uses and therefore behind the
 * same gates. It never has Start or Stop: the server sends `powerable: false` for every one.
 */
function infraEnrolledCard(host) {
  const connected = host.power === 'running';
  return card(null, { class: 'inhost' },
    h('div', { class: 'row tight' },
      h('span', { class: `dot ${connected ? 'ok live' : ''}`.trim() }),
      h('h2', { class: 'card-title', text: host.hostname }),
      pill(connected ? 'connected' : 'away', connected ? 'ok' : '', { dot: false }),
      host.maintenance?.drained ? pill('drained', 'warn', { dot: false }) : null,
      h('span', { class: 'spacer' }),
      h('span', { class: 'caption', text: host.owner?.name ? `enrolled by ${host.owner.name}` : 'enrolled by an org' }),
      infraHostControls(host, state.infra.data?.capabilities),
    ),
    h('p', { class: 'caption' }, [
      // "Away" is not an alarm. It carries WHEN, because that is the whole of what there is to know.
      connected ? null
        : host.heartbeatAgeSeconds === null ? 'never connected'
          : `last seen ${compactDuration(host.heartbeatAgeSeconds)} ago`,
      connected ? (host.tunnelConnected ? 'tunnel connected' : 'no tunnel') : null,
      `${host.devices.total} device${host.devices.total === 1 ? '' : 's'}`,
      host.devices.ready ? `${host.devices.ready} ready` : null,
      host.sessions?.active ? `${host.sessions.active} session${host.sessions.active === 1 ? '' : 's'} running` : null,
      `protocol v${host.protocolVersion}`,
    ].filter(Boolean).join(' · ')),
    (host.alerts || []).length
      ? h('div', { class: 'stack tight mt-md' }, host.alerts.map((a) =>
          h('p', { class: `caption ${a.severity === 'critical' ? 'bad-text' : 'warn-text'}`, text: a.message })))
      : null,
  );
}

function infraHosts(data) {
  const enrolled = data.enrolled || [];
  const retired = data.retired || [];
  /**
   * WHAT WAS RETIRED, AND THE WAY BACK. Retiring took a machine off every screen, including any
   * that could have shown it had been retired — so a mis-click could only be undone by getting to
   * that machine and running its agent. Listed last and plainly: it is a record, not part of the
   * fleet above it.
   */
  const retiredGroup = retired.length
    ? [
        h('h2', { class: 'card-title mt-md', text: 'Retired' }),
        h('p', { class: 'page-sub mb-gap', text:
          'Machines somebody took out of the fleet. They are in none of the counts, the health or '
          + 'the cost above, and their history is kept. Running the agent on one brings it back, '
          + 'and so does Restore.' }),
        card(null, { class: 'flush' },
          h('div', null, retired.map((host) => infraRetiredRow(host, data.capabilities)))),
      ]
    : null;
  if (!(data.hosts || []).length && !enrolled.length) {
    return [
      // "Ever" was the word. With a retired host in the record it is no longer true.
      retired.length
        ? empty('No host is in the fleet right now.', 'Every machine that registered has been retired.')
        : empty('No host has ever registered with this control plane.',
          'Start a worker agent and it appears within a heartbeat.'),
      retiredGroup,
    ];
  }
  return [
    h('p', { class: 'page-sub mb-gap', text:
      'Every machine this farm runs on. A host is billed while it is POWERED ON, whether or not '
      + 'anything is allocated on it — which is a different question from what a tenant consumed.' }),
    (data.hosts || []).length
      ? h('div', { class: 'stack' }, data.hosts.map((host) => infraHostCard(host, data.cost?.rate)))
      : empty('The farm has no host of its own.',
        'Every machine connected right now is one an org enrolled itself.'),
    enrolled.length
      ? [
          h('h2', { class: 'card-title mt-md', text: 'Enrolled agents' }),
          h('p', { class: 'page-sub mb-gap', text:
            'Machines an org connected itself to share its own devices. They are not the farm’s: '
            + 'they cost it nothing, they are in none of the counts or the health above, and one '
            + 'that is away is a closed laptop rather than an outage.' }),
          h('div', { class: 'stack' }, enrolled.map((host) => infraEnrolledCard(host))),
        ]
      : null,
    retiredGroup,
  ];
}

/* ---------------------------------------------------------------- the cloud estate */

/**
 * Everything this app has in the cloud, and what it costs when nothing is running.
 *
 * WHY THIS SECTION EXISTS SEPARATELY FROM HOSTS. A host is a machine running an agent — one VM on
 * this farm. The project also holds the CONTROL PLANE, which had never appeared anywhere in the
 * product, 180 GB of persistent disk, three snapshots and two reserved addresses. None of those
 * care whether a VM is running, so **"we stopped it, so it costs nothing" was never true** and there
 * was no surface that could say so.
 *
 * THE FLOOR IS THE HEADLINE. Everything else on this page is about the variable cost — what is on
 * right now. This is the number underneath it, and it is the one that does not go away when you
 * press Stop.
 */
async function refreshInfraCloud(force = false) {
  if (state.infraCloud.loading) return;
  state.infraCloud.loading = true;
  try {
    const data = await api(`/v1/infra/cloud${force ? '?refresh=1' : ''}`);
    state.infraCloud = { data, loaded: true, loading: false, error: null };
  } catch (e) {
    // The previous answer is kept. An estate view that blanks on a transient failure is useless at
    // exactly the moment somebody is trying to work out what they are paying for.
    state.infraCloud = { ...state.infraCloud, loaded: true, loading: false, error: e.message };
  }
}

/**
 * Run a snapshot operation and then RE-READ THE PROJECT.
 *
 * `runInfraOperation` refreshes the overview; the list this page draws is the cloud inventory, which
 * is a different request with a minute's cache. Forced, so the snapshot somebody just took is on the
 * page when the toast says it is, rather than fifty seconds later.
 */
async function runSnapshotOperation(path, body, pending) {
  await runInfraOperation(path, body, { pending });
  await refreshInfraCloud(true);
  render();
}

function askSnapshot(disk) {
  const reason = h('input', {
    class: 'field', type: 'text', maxlength: '200', autocomplete: 'off',
    placeholder: 'Why, for the log — before the upgrade, weekly…',
  });
  confirmDialog({
    title: `Take a snapshot of ${disk.name}?`,
    lead: 'A restore point for this disk, kept in the project until somebody deletes it.',
    removesLabel: 'What happens',
    removes: [
      'the provider copies the disk as it is right now; the machine keeps running',
      'a busy disk takes a few minutes, and this page follows it',
      // Billed on bytes STORED, which is the number nobody guesses right. Said before the click.
      `it is billed on the bytes it stores, not on the ${disk.sizeGb} GB the disk could hold`,
    ],
    keeps: disk.attachedTo
      ? `Taken from a running machine it is crash-consistent: restoring it is like ${disk.attachedTo} coming back from a power cut.`
      : 'Nothing is stopped or changed.',
    fields: [h('label', { class: 'stack tight' },
      h('span', { class: 'micro', text: 'Reason (optional)' }), reason)],
    confirm: 'Take snapshot',
    confirmClass: 'primary',
    onConfirm: () => runSnapshotOperation(
      `/v1/infra/cloud/disks/${encodeURIComponent(disk.name)}/snapshot`,
      { ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) },
      `Asking the cloud provider to snapshot ${disk.name}…`,
    ),
  });
}

/**
 * DELETING A SNAPSHOT IS THE ONE THING ON THIS PAGE THAT CANNOT BE UNDONE, and the dialog says so in
 * its first line rather than in a consequence somebody skims.
 */
function askDeleteSnapshot(snapshot) {
  const reason = h('input', {
    class: 'field', type: 'text', maxlength: '200', autocomplete: 'off',
    placeholder: 'Why, for the log — superseded, taken by mistake…',
  });
  confirmDialog({
    title: `Delete ${snapshot.name}?`,
    lead: 'This cannot be undone. The restore point is gone the moment the provider confirms it.',
    removes: [
      `${snapshot.name}${snapshot.createdAt ? `, taken ${ago(snapshot.createdAt)}` : ''}`,
      `the ability to restore ${snapshot.sourceDisk || 'its disk'} to that moment`,
    ],
    keeps: `${snapshot.sourceDisk || 'Its disk'} keeps its newer restore point: this page will not delete the newest one.`,
    fields: [h('label', { class: 'stack tight' },
      h('span', { class: 'micro', text: 'Reason (optional)' }), reason)],
    confirm: 'Delete snapshot',
    onConfirm: () => runSnapshotOperation(
      `/v1/infra/cloud/snapshots/${encodeURIComponent(snapshot.name)}/delete`,
      { ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) },
      `Asking the cloud provider to delete ${snapshot.name}…`,
    ),
  });
}

/** Bytes, at the resolution a person reads them. */
function gb(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  const value = bytes / 1024 ** 3;
  return value >= 100 ? `${Math.round(value)} GB` : `${value.toFixed(1)} GB`;
}

function infraCloud(data) {
  const { data: inv, loaded, error } = state.infraCloud;
  if (!loaded) {
    if (!state.infraCloud.loading) void refreshInfraCloud().then(render);
    return [h('p', { class: 'empty' }, h('strong', { text: 'Reading the project…' }))];
  }

  if (!inv?.configured) {
    return [
      card(null, { class: 'gate' },
        h('p', { class: 'card-title', text: 'This control plane cannot see the cloud' }),
        h('p', { class: 'help', text:
          'Reading the project needs the same credential power control does — a service account on '
          + 'the control plane and GCP_PROJECT set. Until then this page can only show machines that '
          + 'registered an agent, which is not the same thing as what you are paying for. '
          + 'docs/RUNBOOK.md has the commands.' })),
    ];
  }

  const c = inv.cost || {};
  const cur = c.currency || '';
  const amount = (v) => (v === null || v === undefined ? '—' : `${cur}${Math.round(v).toLocaleString()}`);

  const stat = (label, value, note, tone) => card(null, { class: `stat stack tight${tone === 'bad' ? ' stat-bad' : ''}` },
    h('p', { class: 'micro', text: label }),
    h('p', { class: 'row tight' }, h('span', { class: `dot ${tone || ''}`.trim() }), h('span', { class: 'val', text: value })),
    h('p', { class: 'caption', text: note }),
  );

  const running = (inv.instances || []).filter((i) => i.status === 'RUNNING').length;

  const row = (dot, name, code, detail, right, rightTitle, action = null) => h('div', { class: 'buildrow' },
    h('span', { class: 'row tight idc' },
      h('span', { class: `dot ${dot || ''}`.trim() }),
      h('span', { class: 'secondary', text: name }),
      code ? h('code', { class: 'caption', text: code }) : null),
    h('span', { class: 'caption', text: detail }),
    h('span', { class: 'spacer' }),
    h('span', { class: 'val', text: right, title: rightTitle || null }),
    action,
  );

  /**
   * SNAPSHOT CONTROLS, drawn from what the SERVER says about each row (ADR-0053).
   *
   * Two gates, the way power has two: `capabilities.snapshots` says this deployment may change
   * snapshots at all, and each disk's `snapshottable` / each snapshot's `deletable` says whether
   * THIS one may be. A page that drew from the first alone would offer Delete on the newest restore
   * point of every disk and be refused on each.
   */
  const canSnapshot = Boolean(data?.capabilities?.snapshots);

  return [
    h('p', { class: 'page-sub mb-gap', text:
      `Everything in ${inv.project}. Machines are only part of it — disks, snapshots and reserved `
      + 'addresses are billed whether or not anything is running, which is the floor under every '
      + '"we stopped it, so it costs nothing".' }),

    error
      ? card(null, { class: 'gate' },
          h('p', { class: 'card-title', text: 'These numbers are not current' }),
          h('p', { class: 'help', text: `The cloud API did not answer: ${error}` }))
      : null,

    h('div', { class: 'statgrid mb-gap' },
      /**
       * THE FLOOR FIRST, and it is the only figure on this page that is news. Everything else the
       * console already says somewhere; this is the one nobody has seen.
       */
      stat('Floor, per month', amount(c.floorPerMonth),
        'With every machine switched off', c.floorPerMonth ? 'warn' : ''),
      stat('Running now', c.runningPerHour === null || c.runningPerHour === undefined
        ? '—' : `${amount(c.runningPerHour)}/h`,
        `${running} of ${(inv.instances || []).length} instances on`, running ? 'warn' : ''),
      stat('Disks', amount(c.byKind?.disks),
        `${(inv.disks || []).length} · ${(inv.disks || []).reduce((n, d) => n + d.sizeGb, 0)} GB`),
      stat('Snapshots', amount(c.byKind?.snapshots),
        `${(inv.snapshots || []).length} · ${gb((inv.snapshots || []).reduce((n, s) => n + (s.storageBytes || 0), 0))} stored`),
    ),

    (c.unpriced || []).length
      ? card(null, { class: 'gate waiting' },
          h('p', { class: 'card-title', text: 'Some of this is not priced' }),
          h('p', { class: 'help', text:
            `No rate is configured for ${c.unpriced.join(', ')}. Those resources are listed with `
            + 'their size and no money rather than with a number this farm made up — see '
            + 'deploy/docker-compose.prod.yml for the variables.' }))
      : null,

    card('Instances', { class: 'flush' },
      h('div', null, (inv.instances || []).map((i) => row(
        i.status === 'RUNNING' ? 'warn' : '',
        i.name,
        i.machineType,
        [
          i.status.toLowerCase(),
          i.zone,
          // The fact that is genuinely new here: which of these is the control plane. It runs the
          // page you are reading and had never been listed as infrastructure anywhere.
          i.isFleetHost ? 'runs a worker agent' : 'not in the fleet',
        ].join(' · '),
        i.rateHourly === null ? '—' : `${cur}${i.rateHourly}/h`,
        i.rateHourly === null ? 'no rate configured for this instance' : null,
      )))),

    card('Disks', { class: 'flush' },
      h('div', null, (inv.disks || []).map((d) => row(
        // An unattached disk is pure waste and is the one thing in this list worth a colour.
        d.attachedTo ? '' : 'bad',
        d.name, d.type,
        [
          `${d.sizeGb} GB`,
          d.zone,
          d.attachedTo ? `attached to ${d.attachedTo}` : 'NOT ATTACHED — billed for nothing',
        ].join(' · '),
        amount(d.costPerMonth), 'per month',
        canSnapshot && d.snapshottable
          ? btn('Snapshot', 'tiny ghost', () => askSnapshot(d))
          : null,
      )))),

    card('Reserved addresses', { class: 'flush' },
      h('div', null, (inv.addresses || []).map((a) => row(
        a.billed ? 'warn' : '',
        a.name, a.address,
        [
          a.region,
          a.attachedTo ? `on ${a.attachedTo}` : 'unattached',
          /**
           * THE COUNTER-INTUITIVE ONE. GCE bills a reserved address whenever it is NOT attached to a
           * RUNNING instance — so stopping a VM starts a charge on its address rather than ending
           * one. Nobody discovers that from a status of IN_USE, which is why this says it in words.
           */
          a.billed ? 'BILLED — not on a running instance' : 'free while its instance runs',
        ].join(' · '),
        amount(a.costPerMonth), 'per month',
      )))),

    card('Snapshots', { class: 'flush' },
      (inv.snapshots || []).length
        ? h('div', null, (inv.snapshots || []).map((s) => row(
            '', s.name, s.sourceDisk || '',
            [
              // Billed on bytes STORED, not on the disk it came from — a mostly-empty 150 GB disk
              // snapshots to a few GB, and showing 150 would overstate this tenfold.
              `${gb(s.storageBytes)} stored`,
              `restores ${s.diskSizeGb} GB`,
              s.createdAt ? `taken ${ago(s.createdAt)}` : null,
              // Still being written, or on its way out. Said, because a row that is not READY is
              // not a restore point yet and looks exactly like one that is.
              s.status && s.status !== 'READY' ? s.status.toLowerCase() : null,
              /**
               * WHY IT CANNOT BE DELETED, in words, on the row. The newest restore point of a disk
               * is kept on purpose, and a Delete button that is simply missing from one row out of
               * four reads as a bug rather than as a decision.
               */
              canSnapshot && !s.deletable && s.keptBecause ? `kept: ${s.keptBecause}` : null,
            ].filter(Boolean).join(' · '),
            amount(s.costPerMonth), 'per month',
            canSnapshot && s.deletable
              ? btn('Delete', 'tiny ghost danger', () => askDeleteSnapshot(s))
              : null,
          )))
        : empty('No snapshots.', 'Nothing is being kept against a catastrophe.')),

    h('p', { class: 'caption mt-md' },
      `Read from the project ${inv.fetchedAt ? ago(inv.fetchedAt) : 'just now'}, cached for a minute. `,
      btn('Refresh', 'tiny ghost', async () => {
        await refreshInfraCloud(true);
        render();
      })),
  ];
}

/* ------------------------------------------------------------------ services */

/**
 * What is RUNNING on the machines, as opposed to what the machines are.
 *
 * ONLY WHAT THE CONTROL PLANE CAN ACTUALLY OBSERVE. A services page listing Caddy, coturn, Appium
 * and Docker because they are in the deploy scripts would be listing intentions: nothing reports
 * their state to this process, so every row would read "unknown" forever, or worse, "running"
 * because somebody assumed. Three things do report:
 *
 *   the API itself, which is answering this request;
 *   Postgres, which just answered a probe;
 *   each host's worker agent — twice over, and the two halves fail independently. A beat says the
 *   agent process is alive and can reach the control plane over HTTPS; the tunnel says automation
 *   and live view can reach the DEVICES. A farm where every agent beats and no tunnel is connected
 *   reads perfectly healthy and cannot run a single test.
 *
 * The rest is named as a gap rather than invented, and the gap closes when the agent reports it —
 * not when this file guesses.
 */
function infraServices(data) {
  const cp = data.controlPlane || {};
  const row = (name, where, status, detail) => h('div', { class: 'buildrow' },
    h('span', { class: 'row tight idc' },
      h('span', { class: `dot ${HEALTH_TONE[status] || ''} ${status === 'healthy' ? 'live' : ''}`.trim() }),
      h('span', { class: 'secondary', text: name }),
      h('code', { class: 'caption', text: where })),
    h('span', { class: 'caption', text: detail }),
    h('span', { class: 'spacer' }),
    pill(status, HEALTH_TONE[status] || '', { dot: false }),
  );

  const rows = [
    row('Control plane API', 'mfarm-cp', 'healthy',
      `Answering this request · build ${cp.shortSha || '—'} · up ${cp.uptimeSeconds ? compactDuration(cp.uptimeSeconds) : '—'}`),
    row('PostgreSQL', 'mfarm-cp', cp.dbLatencyMs === null ? 'down' : cp.dbLatencyMs > 1000 ? 'degraded' : 'healthy',
      cp.dbLatencyMs === null ? 'Did not answer a probe' : `Answered a probe in ${cp.dbLatencyMs}ms`),
  ];

  for (const host of data.hosts || []) {
    const beating = host.reachability === 'live';
    // A host that is off, or on its way off, has no agent to hear from: not DOWN, the same as its
    // tunnel row below says (#345). Red here sat beside "no tunnel is expected" for one machine.
    const asleep = !beating && (host.power === 'stopped' || host.power === 'stopping');
    // Booting after a Start: its agent has not started yet, which is expected, not DOWN (#345).
    const waking = !beating && host.power === 'starting';
    const since = host.heartbeatAgeSeconds === null ? '' : ` · last one ${compactDuration(host.heartbeatAgeSeconds)} ago`;
    rows.push(row('Worker agent', host.hostname,
      waking ? 'starting' : asleep ? 'unknown'
        : beating ? 'healthy' : host.reachability === 'stale' ? 'degraded' : host.reachability === 'unknown' ? 'unknown' : 'down',
      waking
        ? `The host is starting. Its agent reports in a few minutes after boot${since}`
        : asleep
        ? `The host is ${host.power === 'stopping' ? 'being powered off' : 'not powered on'}, so no heartbeat is expected${since}`
        : host.heartbeatAgeSeconds === null ? 'Has never sent a heartbeat'
          : `Last heartbeat ${compactDuration(host.heartbeatAgeSeconds)} ago · expected every 10s`));
    rows.push(row('Agent tunnel', host.hostname,
      host.tunnelConnected ? 'healthy' : host.power === 'running' ? 'down' : host.power === 'starting' ? 'starting' : 'unknown',
      host.tunnelConnected
        ? 'Connected — live view and automation can reach this host'
        : host.power === 'running'
          ? 'Not connected — live view and automation cannot reach this host, even though it is beating'
          : host.power === 'starting'
            ? 'The host is starting. The tunnel connects when its agent does'
            : host.power === 'stopping'
              ? 'The host is being powered off, so no tunnel is expected'
              : 'The host is not powered on, so no tunnel is expected'));
  }

  return [
    h('p', { class: 'page-sub mb-gap', text:
      'The processes this control plane can actually see. Each row is something that reports its '
      + 'own state; nothing here is inferred from a deploy script.' }),
    card(null, { class: 'flush' }, h('div', null, rows)),
    card('What is NOT on this list', { class: 'gate' },
      h('p', { class: 'help', text:
        'Caddy, coturn, Appium, Docker and the cvd instances all run on these machines and none of '
        + 'them reports its state to the control plane, so they are absent rather than listed as '
        + '"unknown" forever. Restarting any of them is still an SSH session. When the agent '
        + 'reports a service, it appears here — and not before.' }),
    ),
  ];
}

/* ------------------------------------------------------------------ devices */

function infraDevices(data) {
  const f = data.fleet || {};
  const d = f.devices || {};
  const stateRow = (label, n, tone, note) => h('div', { class: 'buildrow' },
    h('span', { class: 'row tight idc' },
      h('span', { class: `dot ${tone || ''}`.trim() }),
      h('span', { class: 'secondary', text: label })),
    h('span', { class: 'caption', text: note }),
    h('span', { class: 'spacer' }),
    h('span', { class: 'val', text: String(n ?? 0) }),
  );

  return [
    h('p', { class: 'page-sub mb-gap', text:
      'Capacity, by the machine it sits on. This is the same fleet the Fleet screen shows, counted '
      + 'the way an operator sizes a farm rather than the way a tester picks a device.' }),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        card('Capacity by host', { class: 'flush' },
          h('div', null, (data.hosts || []).map((host) => h('div', { class: 'buildrow' },
            h('span', { class: 'row tight idc' },
              h('span', { class: `dot ${host.devices.ready ? 'ok' : 'warn'}` }),
              h('span', { class: 'secondary', text: host.hostname }),
              h('code', { class: 'caption', text: host.region })),
            h('span', { class: 'caption', text:
              `${host.devices.ready} ready · ${host.devices.allocated} in use`
              + (host.devices.quarantined ? ` · ${host.devices.quarantined} quarantined` : '')
              + (host.devices.offline ? ` · ${host.devices.offline} offline` : '') }),
            h('span', { class: 'spacer' }),
            h('span', { class: 'val', text: String(host.devices.total) }),
          )))),
        card('Every device, by state', { class: 'flush' },
          h('div', null,
            stateRow('Ready', d.ready, 'ok', 'Allocatable right now'),
            stateRow('In use', d.allocated, 'accent', 'Reserved or running a session'),
            stateRow('Cleaning', d.cleaning, '', 'Being reset between tenants'),
            stateRow('Preparing', d.preparing, '', 'Recovering from quarantine'),
            stateRow('Quarantined', d.quarantined, d.quarantined ? 'bad' : '', 'Withdrawn from the pool'),
            stateRow('Offline', d.offline, d.offline ? 'warn' : '', 'Known, not answering'),
          )),
        // Said in words, so the totals above are not read as "everything connected to this farm".
        f.enrolledDevices?.total
          ? h('p', { class: 'caption mt-md', text:
              `Not counted above: ${f.enrolledDevices.total} device${f.enrolledDevices.total === 1 ? '' : 's'} `
              + 'on machines orgs enrolled themselves. Those belong to their org alone and are not '
              + 'capacity this farm offers.' })
          : null,
      ),
      h('div', { class: 'rail' },
        card('Demand', {},
          kv([
            ['Sessions active', String(f.sessions?.active ?? 0)],
            ['Waiting', String(f.sessions?.queued ?? 0)],
            ['Longest wait', f.sessions?.oldestQueuedSeconds
              ? compactDuration(f.sessions.oldestQueuedSeconds) : 'nobody waiting'],
            ['Load', f.loadPct === null || f.loadPct === undefined ? '—' : `${f.loadPct}%`],
          ]),
          h('p', { class: 'caption mt-md', text:
            'Load is allocated devices over USABLE ones — ready plus already allocated. A '
            + 'quarantined device is not idle capacity going to waste, it is capacity that is gone, '
            + 'and counting it would make a farm with one broken device look permanently underloaded.' }),
        ),
        card('Open the fleet', {},
          h('p', { class: 'caption', text:
            'Per-device detail, live view, quarantine and recovery all live on the Fleet screen. '
            + 'This page is about the machines underneath them.' }),
          h('div', { class: 'mt-md' }, btn('Open Fleet', 'ghost', () => go('#/fleet'))),
        ),
      ),
    ),
  ];
}

/* ------------------------------------------------------------------ usage & cost */

/**
 * The trend, drawn as bars from `host_power_intervals` (migration 054).
 *
 * FOURTEEN DAYS WITH NO GAPS, because the server fills empty days with zeros rather than omitting
 * them — a trend line that silently skips its cheapest days slopes the wrong way.
 */
function infraTrend(trend, rate) {
  const max = Math.max(1, ...trend.map((t) => t.poweredHours));
  return card('Cost trend', {},
    h('p', { class: 'caption', text: 'Powered hours per day, across every host, for the last fortnight.' }),
    h('div', { class: 'trend mt-md' }, trend.map((t) => h('div', {
      class: 'trend-col',
      title: `${t.date}: ${t.poweredHours}h${t.cost === null ? '' : ` · ${cost(t.cost, rate)}`}`,
    },
      h('i', { style: { height: `${Math.max(2, (t.poweredHours / max) * 100)}%` } }),
      h('span', { class: 'micro', text: t.date.slice(8) }),
    ))),
  );
}

function infraUsage(data) {
  const c = data.cost || {};
  if (!c.rate) {
    // An elapsed-hours page with no currency is still useful, and inventing a rate is not. Same
    // rule `/v1/hosts` follows: a measurement or nothing, never a plausible number.
    return [
      card(null, { class: 'gate' },
        h('p', { class: 'card-title', text: 'No hourly rate is configured' }),
        h('p', { class: 'help', text:
          'Set HOST_HOURLY_COST and COST_CURRENCY on the control plane and every figure below gains '
          + 'a currency. Until then this page shows powered TIME, which needs no rate and is the '
          + 'alarming half anyway.' })),
      infraTrend(c.trend || [], null),
    ];
  }

  const stat = (label, value, note, tone) => card(null, { class: `stat stack tight${tone === 'bad' ? ' stat-bad' : ''}` },
    h('p', { class: 'micro', text: label }),
    h('p', { class: 'row tight' }, h('span', { class: `dot ${tone || ''}`.trim() }), h('span', { class: 'val', text: value })),
    h('p', { class: 'caption', text: note }),
  );

  return [
    h('div', { class: 'statgrid mb-gap' },
      stat('Running now', c.runningPerHour === null ? '—' : `${cost(c.runningPerHour, c.rate)}/h`,
        // The default, and it says so: a host can carry its own rate.
        `${cost(c.rate.hourly, c.rate)}/hour per host unless it has its own rate`,
        c.runningPerHour ? 'warn' : ''),
      stat('Today', cost(c.today, c.rate), 'Since midnight'),
      stat('This month', cost(c.monthToDate, c.rate), 'Month to date'),
      /**
       * TWO PROJECTIONS, DELIBERATELY, and the page says which is which.
       *
       * "If it stays as it is" is the alarming reading and it is the right one for a host somebody
       * left on overnight. On a farm that is switched off most of the time it is ALWAYS wrong in the
       * same direction, though, and a figure that is always wrong in the same direction is one
       * people learn to discount. "If the month looks like the fortnight" is the other bracket.
       * Neither is the truth; between them an operator can see which they are being asked to worry
       * about.
       */
      stat('If it stays as it is', cost(c.estimatedMonth?.value, c.rate), c.estimatedMonth?.basis || ''),
      stat('If it carries on as it has', cost(c.estimatedMonthAtRecentRate?.value, c.rate),
        c.estimatedMonthAtRecentRate?.basis || ''),
    ),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        infraTrend(c.trend || [], c.rate),
        /**
         * THE TRAILING FIGURE IS TODAY'S, not "since it came up".
         *
         * `sinceUp` is null for a host that is not running — correctly, since a stopped machine has
         * no current power-on to measure from — and this column has no header, so a stopped host
         * put a bare em-dash in the one place the eye goes for the number. Today's cost is defined
         * for every host in the list, including the ones that were on this morning and are off now,
         * which is exactly the row somebody is scanning for.
         */
        card('Cost by host', { class: 'flush' },
          h('div', null, (data.hosts || []).map((host) => h('div', { class: 'buildrow' },
            h('span', { class: 'row tight idc' },
              h('span', { class: `dot ${host.power === 'running' ? 'warn' : ''}`.trim() }),
              h('span', { class: 'secondary', text: host.hostname })),
            h('span', { class: 'caption', text: [
              `${cost(host.cost?.monthToDate, c.rate)} this month`,
              host.cost?.sinceUp === null ? 'not running' : `${cost(host.cost.sinceUp, c.rate)} this power-on`,
              host.utilisationPct === null ? null : `${host.utilisationPct}% used`,
            ].filter(Boolean).join(' · ') }),
            h('span', { class: 'spacer' }),
            h('span', { class: 'val', text: cost(host.cost?.today, c.rate), title: 'today' }),
          )))),
      ),
      h('div', { class: 'rail' },
        (c.idle || []).length
          ? card('Powered on and barely used', {},
              h('p', { class: 'caption', text:
                'Hosts that have been on for hours today with almost nothing running on them. This '
                + 'is the shape of the 2026-09-11 incident: twenty hours of "4 of 5 ready", two '
                + 'minutes of actual device time.' }),
              h('div', { class: 'stack mt-md' }, c.idle.map((i) => h('div', { class: 'inset stack tight' },
                h('p', { class: 'row tight' },
                  h('strong', { text: i.hostname }),
                  h('span', { class: 'spacer' }),
                  h('span', { class: 'val warn-text', text: cost(i.wastedCost, c.rate) })),
                h('p', { class: 'caption', text:
                  `${i.poweredHours}h powered, ${i.utilisationPct}% of its device time used.` }),
                // Which of the two idlenesses this is. A host nobody asked anything of is a
                // different problem from one that was asked and barely used.
                h('p', { class: 'caption', text: i.utilisationPct === 0
                  ? 'Nothing ran on it at all today.'
                  : 'Something ran, and left most of its devices idle.' })))))
          : card('Nothing is idling', {},
              h('p', { class: 'caption', text:
                'Every host that has been on for more than two hours today is being used. A host '
                + 'that was off contributes nothing here — "nothing ran because the machine was '
                + 'off" is not underuse.' })),
        card('What this measures', {},
          h('p', { class: 'caption', text:
            'POWERED TIME, not tenant consumption. The two disagree on purpose: a host that ran all '
            + 'night with idle devices costs a full night and meters almost nothing. Per-tenant '
            + 'usage lives on Settings.' }),
          h('p', { class: 'caption mt-md', text:
            'History begins when this page shipped. Currently-running hosts were backfilled from '
            + 'when they came up; nothing earlier was invented.' }),
        ),
      ),
    ),
  ];
}

/* ------------------------------------------------------------------ events */

const EVENT_TONE = { info: '', warning: 'warn', critical: 'bad' };

/**
 * A device event names the device as every other screen does (#345). The server's title uses the
 * model string, `cuttlefish`, for what the Fleet calls "Unprofiled device"; the class names live
 * here, so the title is rebuilt from the device the event carries.
 */
export function eventTitle(e) {
  return e.device ? `${deviceName(e.device)} ${e.device.what}`.trim() : e.title;
}

function infraEventList(events, title) {
  if (!events.length) {
    return card(title, {}, empty('Nothing has happened.', 'No operation, device change or power event in this window.'));
  }
  return card(title, { class: 'flush' },
    h('div', null, events.map((e) => h('div', { class: 'buildrow' },
      h('span', { class: 'row tight idc' },
        h('span', { class: `dot ${EVENT_TONE[e.severity] || ''}`.trim() }),
        h('span', { class: 'secondary', text: eventTitle(e) })),
      h('span', { class: 'caption', text: e.detail || '' }),
      h('span', { class: 'spacer' }),
      e.actor ? h('span', { class: 'caption', text: e.actor }) : null,
      h('span', { class: 'caption', text: ago(e.at) }),
    ))));
}

/** How an operation's outcome reads, and what colour it carries. See migration 053 for the five. */
const OP_RESULT = {
  accepted:  { label: 'in progress', tone: '' },
  succeeded: { label: 'success', tone: 'ok' },
  noop:      { label: 'no change', tone: '' },
  failed:    { label: 'failed', tone: 'bad' },
  // Amber, never red. "We asked and never found out" is not a failure, and colouring it as one is
  // how somebody presses Start on a machine that is already starting.
  unknown:   { label: 'unknown', tone: 'warn' },
};

/**
 * THE OPERATIONS HISTORY, with the five filters the brief asks for and no sixth.
 *
 * Date, user, host, action and success/failure are each a column and an index (migration 053).
 * Nothing here is filtered in the browser: a filter that pages the whole table in and then discards
 * most of it stops working exactly when the log is long enough to need filtering.
 *
 * OUTCOME IS COARSE ON PURPOSE — success or failure, not four checkboxes. The four-value result is
 * on every row; making the reader decide whether `no change` counts as success before they can
 * search is the work a filter is supposed to do for them.
 */
function infraOperationsLog(data) {
  const { rows, facets, loaded, filter } = state.infraOps;
  if (!loaded) {
    if (!state.infraOps.loading) void refreshInfraOps().then(render);
    return card('Operations', {}, h('p', { class: 'empty' }, h('strong', { text: 'Loading…' })));
  }

  const apply = (patch) => {
    Object.assign(state.infraOps.filter, patch);
    state.infraOps.loaded = false;
    render();
  };
  const select = (name, value, options, onChange) => h('select', {
    class: 'field narrow', onchange: (e) => onChange(e.target.value),
  }, [h('option', { value: '', selected: value === '' }, name),
      ...options.map(([v, label]) => h('option', { value: v, selected: value === v }, label))]);

  const since = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

  /**
   * THE FILTERS SIT ABOVE THE TABLE, not in the card's header slot.
   *
   * `aside` is one element beside a title and it works for a button; five selects put there wrap
   * into the heading and push it around as the facet lists grow. Their own row also gives them
   * somewhere to wrap TO on a narrow window.
   */
  const filters = h('div', { class: 'row tight opsfilters' },
      select('Any time', filter.from, [
        [since(1), 'Last 24 hours'], [since(7), 'Last 7 days'], [since(30), 'Last 30 days'],
      ], (v) => apply({ from: v })),
      select('Anyone', filter.actor,
        (facets?.actors || []).filter((a) => a.userId).map((a) => [a.userId, a.email]),
        (v) => apply({ actor: v })),
      select('Any host', filter.target,
        (facets?.targets || []).filter((t) => t.kind === 'host').map((t) => [t.id, t.label]),
        (v) => apply({ target: v })),
      select('Any action', filter.action,
        (facets?.actions || []).map((a) => [a, a]), (v) => apply({ action: v })),
      select('Any outcome', filter.outcome,
        [['ok', 'Succeeded'], ['bad', 'Failed or unknown']], (v) => apply({ outcome: v })),
  );

  return card('Operations', {},
    filters,
    rows.length
      // `.tablewrap`, because `.table` carries a 760px minimum: without it a narrow window scrolls
      // the whole page sideways instead of the table.
      ? h('div', { class: 'tablewrap mt-md' }, h('table', { class: 'table' },
          h('thead', null, h('tr', null,
            h('th', { text: 'Time' }), h('th', { text: 'Admin' }), h('th', { text: 'Action' }),
            h('th', { text: 'Target' }), h('th', { text: 'Result' }), h('th', { text: 'Reason' }),
            h('th', { text: 'Detail' }))),
          h('tbody', null, rows.map((r) => {
            const res = OP_RESULT[r.result] || { label: r.result, tone: '' };
            return h('tr', null,
              h('td', { class: 'caption', title: r.requestedAt }, ago(r.requestedAt)),
              h('td', { class: 'secondary', text: r.actor.email }),
              h('td', { class: 'mono', text: r.action }),
              h('td', { text: r.target.label }),
              h('td', null, pill(res.label, res.tone, { dot: false })),
              // What the operator typed into the dialog (#345). Stored in `params.reason` since 053
              // and shown nowhere, so "why is this host drained" had no answer on the page.
              h('td', { class: 'caption', text: typeof r.params?.reason === 'string' ? r.params.reason : '' }),
              h('td', { class: 'caption', text: r.detail || '' }),
            );
          }))))
      : empty('Nothing matches.', Object.values(filter).some(Boolean)
          ? 'Widen the filters above.'
          : 'No infrastructure operation has been performed on this farm yet.'),
  );
}

function infraEvents(data) {
  return [
    h('p', { class: 'page-sub mb-gap', text:
      'What has happened to this farm. Operators’ actions, every device quarantine and recovery, '
      + 'and every machine coming up or going away — read from the three records that already hold '
      + 'them rather than from a fourth copy that could fall behind.' }),
    /**
     * THE AUDIT FIRST, THE FEED SECOND.
     *
     * The feed answers "what happened"; the audit answers "who did that". Somebody who opens this
     * tab during an incident is usually asking the second question, and the one with filters on it
     * is the one that can be narrowed to an answer.
     */
    infraOperationsLog(data),
    infraEventList(data.events || [], 'Everything, the last week'),
  ];
}

/* ------------------------------------------------------------------ the screen */

function screenInfra() {
  /**
   * `state.lens`, NOT `state.route.lens`, and the difference is not cosmetic.
   *
   * `setRoute` assigns both from one parse precisely so they cannot drift, and every other screen
   * reads the flat one — `screenFleet` does. Reading the nested copy here would work in the browser
   * and silently render the overview under every section in a test that seeds state directly, which
   * is the shape that made a fleet test assert against the catalogue while believing it was looking
   * at the capacity table.
   */
  const section = state.lens || 'overview';
  const { data, loaded } = state.infra;

  /**
   * FIRST PAINT FETCHES AND RENDERS A SKELETON, rather than awaiting before rendering — the same
   * shape `orgGate` uses. Awaiting would leave the person looking at the previous screen while a
   * request is in flight, which reads as a dead click.
   */
  if (!loaded) {
    // NOT WHILE ONE IS ALREADY IN FLIGHT. `refreshInfra` returns immediately in that case, and
    // `.then(render)` would come straight back here — see its comment for the tab-pinning loop that
    // produced.
    if (!state.infra.loading) void refreshInfra().then(render);
    return [
      pageHead([{ label: 'Operations' }], 'Infrastructure', 'Reading the machines…'),
      h('p', { class: 'empty' }, h('strong', { text: 'Loading…' })),
    ];
  }

  return [
    pageHead([{ label: 'Operations' }], 'Infrastructure', infraHeadline(data)),

    h('div', { class: 'row tight mb-gap lensrow', role: 'tablist', 'aria-label': 'Infrastructure' }, INFRA_SECTIONS.map(([key, label]) => h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(section === key),
      class: `lens${section === key ? ' on' : ''}`,
      onclick: () => go(`#/infra/${key}`),
    },
      label,
      // A count only where it is the thing somebody is looking for. "Overview 6" would be noise;
      // "Hosts 2" and an alert count are not.
      key === 'hosts' && data ? h('span', { class: 'lens-n', text: String((data.hosts || []).length) }) : null,
    ))),

    infraStaleness(),

    !data ? empty('The control plane did not answer.',
      'Nothing below can be shown until it does. The banner above says what it said.')
      : section === 'hosts' ? infraHosts(data)
        : section === 'cloud' ? infraCloud(data)
          : section === 'services' ? infraServices(data)
            : section === 'devices' ? infraDevices(data)
              : section === 'usage' ? infraUsage(data)
                : section === 'events' ? infraEvents(data)
                  : infraOverview(data),
  ];
}

function screenHealth() {
  const byState = {};
  for (const d of state.devices) byState[d.state] = (byState[d.state] || 0) + 1;
  const dayAgo = Date.now() - 86_400_000;
  const failures = state.actions.filter((a) => a.state === 'FAILED' && new Date(a.finishedAt || a.requestedAt) > dayAgo);
  const active = state.sessions.filter((s) => LIVE_SESSION_STATES.has(s.state)).length;

  /**
   * A COUNT THAT IS BAD NEWS CARRIES THE BORDER — document 05 §06 draws the failed-actions card
   * with a red edge and the other two plain.
   *
   * The dot alone put the severity inside the card, where it competes with the number; the edge
   * puts it on the card, so a page of five stats says which one to read first from across the room.
   * Only when the count is non-zero: a red border around "0 failed" would be the alarm that cries
   * wolf, which is the thing this console keeps deleting.
   */
  const stat = (label, value, tone, note) => card(null, {
    class: `stat stack tight${tone === 'bad' && value !== '0' ? ' stat-bad' : ''}`,
  },
    h('p', { class: 'micro', text: label }),
    h('p', { class: 'row tight' }, h('span', { class: `dot ${tone || ''}`.trim() }), h('span', { class: 'val', text: value })),
    h('p', { class: 'caption', text: note }),
  );

  return [
    pageHead([{ label: 'Operations' }], 'Farm health', 'What the control plane can see from here.'),
    h('div', { class: 'statgrid mb-gap' },
      stat('Devices ready', `${state.available}/${state.devices.length}`, state.available ? 'ok' : 'warn', state.available ? 'Allocatable now' : 'Nothing can be allocated'),
      stat('Sessions active', String(active), active ? 'accent' : '', 'Holding a device'),
      stat('Queue', String(queuedSessions().length), queuedSessions().length ? 'warn' : 'ok', 'Waiting for capacity'),
      stat('Builds', String(state.apps.length), '', 'In the library'),
      stat('Failed actions', String(failures.length), failures.length ? 'bad' : 'ok', 'Last 24 hours'),
    ),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        card('Device health', { class: 'flush' },
          state.devices.length
            ? h('div', null, state.devices.map((d) => {
                const st = DEVICE_STATE[d.state] || { label: d.state, tone: '' };
                return h('div', { class: 'buildrow' },
                  /**
                   * D9 — THE NAME IS A LINK HERE TOO.
                   *
                   * This page named a device whose health check had failed and then offered no way
                   * to reach it: the reader had to memorise a short id, go to the Fleet, and find
                   * it again. The Fleet solved this by making the whole name block the target
                   * (`fleet-open`), and there is no reason for the operator's page to be the one
                   * surface where a named device is not openable — so it is the same control, not
                   * a second design.
                   */
                  h('button', {
                    class: 'row tight idc fleet-open', type: 'button',
                    title: `Open ${deviceName(d)}`,
                    onclick: () => go(`#/devices/${d.id}`),
                  },
                    h('span', { class: `dot ${st.tone} ${d.state === 'READY' ? 'live' : ''}`.trim() }),
                    h('span', { class: 'secondary', text: deviceName(d) }),
                    h('code', { class: 'caption', text: short(d.id) }),
                  ),
                  h('span', { class: 'caption', text: `${d.platform} ${d.osVersion} · ${d.tier} · ${d.region}` }),
                  h('span', { class: 'spacer' }),
                  /**
                   * D1 — THE OUTCOME AND ITS AGE, which is what document 05 §06 puts on this row and
                   * the one thing a state pill cannot carry. "Available" says a device can be
                   * handed over; it does not say whether the farm has confirmed that in the last
                   * four minutes or has not heard from it since August.
                   */
                  (() => {
                    const c = lastCheck(d);
                    return h('span', { class: `caption${c.tone === 'bad' ? ' bad-text' : c.tone === 'ok' ? ' ok-text' : ''}`, text: c.text });
                  })(),
                  /**
                   * AND THE ONE ACTION THIS PAGE CAN HONESTLY OFFER — with both of its gates.
                   *
                   * ADMIN, because `release-quarantine` is an admin route: a member pressing this
                   * gets a 403, which is a control offered on a premise that is false for them.
                   * Device detail has always gated it this way; the Fleet row does not, and that is
                   * a separate row to fix rather than a pattern to copy.
                   *
                   * NOT ON A HOST-SOURCED QUARANTINE, which is entry 54's defect and the reason
                   * this is a condition and not a button. That device comes back on its own when
                   * its host beats again; authorising a recovery asks the host that is not
                   * answering, and migration 035's timeout then re-quarantines it with a new
                   * reason. Device detail draws the whole nuanced panel for that case, so this row
                   * sends nobody down a path it cannot explain in one word.
                   */
                  d.state === 'QUARANTINED' && d.quarantine?.source !== 'host' && isOrgAdmin()
                    ? btn('Recover', 'tiny ghost', () => askReleaseQuarantine(d))
                    // What it offers instead: the thing that actually brings the device back.
                    : farmHostIsOffFor(d) ? hostOffAction() : null,
                  pill(st.label, st.tone, { dot: false }),
                );
              }))
            : empty('No devices registered.', 'Start a worker and it appears within a heartbeat.'),
        ),
        card('Recent failures', {},
          failures.length
            ? timeline(failures.slice(0, 8).map((a) => ({
                tone: 'bad',
                title: `${KIND_LABEL[a.kind] || a.kind} ${appById(a.appId)?.packageName || short(a.appId)}`,
                note: `${a.error || 'no reason reported'} · ${ago(a.finishedAt || a.requestedAt)}`,
                // The failure happened in a session, and that session's page has its log (#345).
                action: a.sessionId
                  ? { label: 'Open the session', onclick: () => go(`#/sessions/${encodeURIComponent(a.sessionId)}`) }
                  : null,
              })))
            /**
             * THE SCOPE WORD IS THE WHOLE POINT. This card reads app actions, so on a farm whose
             * every device is quarantined it was printing "Nothing has failed in the last day"
             * directly beneath a 0/5 counter and five red rows — a true sentence doing the work of
             * a false one, because nothing was attempted for anything to fail.
             */
            : empty('No app action has failed in the last day.',
                    'Actions only run while somebody holds a device.'),
        ),
      ),
      h('div', { class: 'rail' },
        /**
         * NAMED AND MARKED — document 05 §06: *"Health's most valuable panel is the one that says
         * what the console cannot see... Keeping this panel is the point. An observability page
         * that implies it sees everything is worse than one that names its blind spot."*
         *
         * It was a plain card called "Worker", which reads as one more section. The design gives it
         * the amber edge every other "read this" surface in the console has, and a title that says
         * what it is for rather than what it is about.
         */
        /**
         * THE MACHINES — and this card replaces one headed "What this page cannot see".
         *
         * That card said, correctly at the time, that "the API exposes no host read endpoint". It
         * was true from the day it was written until `GET /v1/hosts` shipped, and a sentence like
         * that is exactly the kind this repo has been bitten by four times: a statement about a
         * constraint, left standing after the constraint went. Deleted rather than softened.
         *
         * Empty for a member, who cannot read the endpoint at all — see `refreshHosts`.
         */
        state.hosts.list.length
          ? card('Machines', {},
              h('p', { class: 'caption' },
                'The hosts your devices run on. A farm host is billed while it is POWERED ON, whether or '
                + 'not anything is allocated on it — which is not the same question as the usage below. '
                + 'A machine you enrolled yourself costs nothing here.'),
              h('div', { class: 'stack mt-md' }, state.hosts.list.map((hst) => {
                const st = { UP: 'ok', QUARANTINED: 'bad', DOWN: '' }[hst.state] ?? '';
                const disk = hst.machine?.diskTotalBytes
                  ? Math.round(100 - (hst.machine.diskFreeBytes / hst.machine.diskTotalBytes) * 100)
                  : null;
                return h('div', { class: 'inset stack tight' },
                  h('span', { class: 'row tight' },
                    h('strong', { text: hst.hostname }),
                    pill(hst.state.toLowerCase(), st),
                    hst.uptimeSeconds !== null
                      ? h('span', { class: 'caption', text: `up ${compactDuration(hst.uptimeSeconds)}` })
                      : null,
                    // Money only where a rate is configured. See `config.ts`: an invented figure
                    // would be rendered as though the farm had measured it.
                    // An enrolled machine is the org's own. It has no cost here, and it says so
                    // rather than leaving a gap where the farm host shows money.
                    hst.kind === 'enrolled' ? pill('your machine', '', { dot: false }) : null,
                    hst.costSinceUp !== null && hst.costSinceUp !== undefined
                      ? h('span', { class: 'caption', text: `~${state.hosts.rate?.currency || ''}${Math.round(hst.costSinceUp).toLocaleString()} so far` })
                      : null),
                  h('p', { class: 'caption', text: [
                    `${hst.devices.ready}/${hst.devices.total} devices ready`,
                    hst.region,
                    hst.lastHeartbeatAt ? `beat ${ago(hst.lastHeartbeatAt)}` : 'never beat',
                  ].join(' · ') }),
                  /**
                   * Migration 044's gauges, WITH THE AGE OF THE READING. All five are green on a
                   * host that stopped reporting an hour before its disk filled, so a number here
                   * without "as of" attached would be the most confident wrong answer on the page.
                   */
                  hst.machine
                    ? h('p', { class: 'caption', text: [
                        disk === null ? null : `disk ${disk}% used`,
                        hst.machine.load1 === null ? null : `load ${hst.machine.load1.toFixed(2)}`,
                        hst.machine.memTotalMb ? `mem ${Math.round(100 - (hst.machine.memAvailableMb / hst.machine.memTotalMb) * 100)}% used` : null,
                        `as of ${ago(hst.machine.at)}`,
                      ].filter(Boolean).join(' · ') })
                    : h('p', { class: 'caption', text: 'This host has reported no machine stats yet.' }),
                );
              })),
            )
          : null,
        usageCard(),
        activityCard(),
      ),
    ),
  ];
}

/* ---------------------------------------------------------------------------- palette */

/**
 * EVERY PAGE IN THE SIDEBAR, as the palette offers it (#329).
 *
 * The palette's Go-to list was written by hand and reached five of the ten sidebar pages: AI
 * testing, Agents, Tunnels, Team and Settings were not in it, so typing "team" answered "Nothing
 * matches that." This is the list both are held to. A test reads `index.html`'s `data-route`
 * buttons and fails when one is missing here, so a new page cannot be left out again. `operator`
 * marks a page drawn only for a fleet operator; `aliases` are words that still find it.
 */
export const NAV_PAGES = [
  { route: 'fleet', label: 'Fleet', icon: 'devices' },
  { route: 'apps', label: 'Apps', icon: 'apps' },
  { route: 'runs', label: 'Runs', icon: 'runs' },
  { route: 'ai', label: 'AI testing', icon: 'ai' },
  { route: 'health', label: 'Health', icon: 'health', aliases: ['farm health'] },
  { route: 'infra', label: 'Infrastructure', icon: 'host', operator: true },
  { route: 'agents', label: 'Agents', icon: 'agents' },
  { route: 'tunnels', label: 'Tunnels', icon: 'agents' },
  { route: 'team', label: 'Team', icon: 'team' },
  // An owner's or admin's page (ADR-0072), offered only to them, by the same rule as `operator`.
  { route: 'audit', label: 'Audit log', icon: 'team', admin: true, aliases: ['security', 'sign-ins'] },
  { route: 'settings', label: 'Settings', icon: 'settings' },
];

/** Fleet's tabs went by other names in the palette ("Open Devices"); those still find them. */
const LENS_ALIASES = { capacity: ['devices'], live: ['sessions'], waiting: ['queue'] };
const LENS_ICONS = { capacity: 'devices', catalogue: 'devices', live: 'sessions', waiting: 'queue' };

/**
 * Everything the palette can do, in two groups and never interleaved.
 *
 * GO TO is a destination and DO is a verb, and 06 is firm that they do not mix: a list where
 * "Open Devices" sits between "Start a device" and "Release your device" makes Enter a keystroke
 * you have to read before pressing. `group` is what `renderPalette` sorts on.
 */
/**
 * EXPORTED so a test can ask what the palette would offer.
 *
 * The list is conditional in several places — a held session, a device's capabilities, and now the
 * fleet operator grant — and every one of those conditions is a promise that the palette never
 * offers something the caller cannot do. A promise nothing can check is one somebody tidies away.
 */
export function commands() {
  const held = heldSession();
  const list = [
    { icon: 'launch',   label: 'Launch a device', group: 'Go to', run: () => go('#/launch') },
    // Every sidebar page, from the one table that lists them (#329). Infrastructure only for an
    // operator, by the rule below.
    ...NAV_PAGES.filter((p) => (!p.operator || isOperator()) && (!p.admin || isOrgAdmin())).map((p) => ({
      icon: p.icon, label: `Open ${p.label}`, aliases: p.aliases || [], group: 'Go to',
      run: () => go(`#/${p.route}`),
    })),
    // Fleet's tabs, by the names on them. The words they used to go by still find them.
    ...LENSES.map(([key, name]) => ({
      icon: LENS_ICONS[key] || 'devices', label: `Fleet: ${name}`, aliases: LENS_ALIASES[key] || [],
      group: 'Go to', run: () => go(`#/fleet/${key}`),
    })),
  ];
  /**
   * OFFERED ONLY TO AN OPERATOR, which is the same rule every other conditional entry in this list
   * follows: a palette entry for a capability the caller does not have is the same lie as a button
   * for one the device lacks.
   */
  if (isOperator()) {
    list.push({ icon: 'host', label: 'Infrastructure: hosts and what they cost', group: 'Go to', run: () => go('#/infra/usage') });
    list.push({ icon: 'host', label: 'Infrastructure: what happened recently', group: 'Go to', run: () => go('#/infra/events') });
  }
  const holding = heldSessions();
  if (holding.length > 1) {
    // One entry per device, by name. "Release your device" with two held released whichever came
    // first in a list, which is not a choice anybody made (#338).
    for (const x of [...holding].reverse()) {
      list.unshift({ icon: 'sessions', label: `Open the cockpit for ${deviceLabel(x)}`, group: 'Go to', run: () => go(`#/sessions/${x.id}`) });
    }
    for (const x of holding) {
      list.push({ icon: 'power', label: `Release ${deviceLabel(x)}`, group: 'Do', run: () => askRelease(x) });
    }
  } else if (held) {
    list.unshift({ icon: 'sessions', label: 'Open your session cockpit', group: 'Go to', run: () => go(`#/sessions/${held.id}`) });
    list.push({ icon: 'power', label: 'Release your device', group: 'Do', run: () => askRelease(held) });
  }
  /**
   * SOMEBODY ELSE'S SESSIONS, for an owner or admin only, and said as such (#355).
   *
   * A member is never offered one: release from the palette acts on the sessions you opened. An
   * admin may need to free a device a stuck CI run or an absent colleague holds, so they get one
   * entry per session NAMING the holder and grouped apart, and the dialog asks again in words.
   */
  if (isOrgAdmin()) {
    for (const x of othersHeldSessions()) {
      const who = holderOf(x) || 'an API key';
      list.push({
        icon: 'power', label: `Release ${deviceLabel(x)}, held by ${who}`,
        note: 'Organisation-wide · admins only', group: 'Organisation (admin)',
        run: () => askRelease(x),
      });
    }
  }
  // Offered only where they would work. A palette entry for a capability the device lacks is the
  // same lie as a button for one.
  if (state.route.name === 'cockpit' && state.live) {
    const dev = deviceById(state.detail?.deviceId);
    const caps = dev?.capabilities || [];
    if (caps.includes('screenshot')) list.push({ icon: 'camera', label: 'Take a screenshot', group: 'Do', run: () => void takeScreenshot() });
    if (caps.includes('logcat')) list.push({ icon: 'logcat', label: state.log.streaming ? 'Pause logcat' : 'Resume logcat', group: 'Do', run: () => toggleLogcat() });
  }
  // Offered only where there is a failure to share — a Share with nothing behind it is a dead end.
  if (state.route.name === 'cockpit' && state.artifacts.sessionId === state.route.id) {
    const f = (state.artifacts.failures || [])[0];
    if (f) list.push({ icon: 'copy', label: 'Share the current failure', note: f.name || '', group: 'Do', run: () => shareDialog(f) });
  }
  /**
   * Device results carry a FRAME rather than an icon — the same component at its smallest size.
   *
   * 12px is small enough to sit inside a result row and large enough that the aspect ratio reads,
   * which is all it has to do: it identifies WHICH device visually, beside a name that identifies
   * which one verbally.
   */
  for (const d of state.devices) {
    if (d.state === 'READY') {
      list.push({ frame: d, label: `Start ${deviceName(d)}`, note: classFreeText(state.devices, d), group: 'Do', run: () => startSession(d) });
    }
    list.push({ frame: d, label: `Open ${deviceName(d)}`, note: geometryText(d), group: 'Go to', run: () => go(`#/devices/${d.id}`) });
  }
  /**
   * LAUNCH LIVES HERE NOW, not in the nav — document 06: the palette is *"the fastest path to
   * everything, and the reason Launch does not need to be a route"*.
   *
   * The nav item is gone, the ROUTE is not. Typing a device name already offers to start it, and
   * that covers the ordinary case; what it does not cover is the one thing the Launch screen
   * uniquely does — choose a build so it is installed BEFORE you arrive at the cockpit. Deleting
   * the nav item without relocating that would have removed a capability rather than moved it,
   * which is the objection that kept the item for three weeks.
   */
  list.push({
    icon: 'launch', label: 'Start a device with a build installed', group: 'Do',
    note: 'picks the class and the APK, then hands you the cockpit',
    run: () => go('#/launch'),
  });
  list.push({ icon: 'upload', label: 'Upload an APK', group: 'Do', run: () => { go('#/apps'); setTimeout(() => $('apk-input')?.click(), 60); } });
  list.push({
    icon: 'copy', label: 'Copy the WebDriver URL', group: 'Do',
    run: async () => {
      try { await navigator.clipboard.writeText(webdriverUrl()); toast('Copied the WebDriver URL', webdriverUrl(), 'ok'); }
      catch { toast('Could not copy', 'The clipboard was refused. Select the text instead.', 'bad'); }
    },
  });
  list.push({ icon: 'collapse', label: 'Toggle the sidebar', group: 'Do', run: () => $('navtoggle').click() });
  // Below 980px the who block, and the Sign out beside it, are not drawn. This is how you still leave.
  list.push({ icon: 'team', label: 'Sign out', group: 'Do', run: () => $('signout').click() });
  return list;
}

/**
 * The matching commands, IN THE ORDER THEY ARE DRAWN.
 *
 * The grouping happens here rather than in `renderPalette`, and that is the whole point: the arrow
 * keys walk this array by index, so a palette that sorted only for display would highlight one row
 * and run another. One order, produced once, read by both.
 *
 * `.sort` is stable in every engine this console runs in, so within a group the commands keep the
 * order `commands()` built them in — which is the order they were reasoned about.
 */
function paletteMatches() {
  const q = $('palette-input').value.trim().toLowerCase();
  const all = commands();
  const hits = q
    ? all.filter((c) => c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q)
        || (c.aliases || []).some((a) => a.includes(q)))
    : all;
  return hits.sort((a, b) => PALETTE_GROUPS.indexOf(a.group) - PALETTE_GROUPS.indexOf(b.group));
}

/**
 * TWO GROUPS, AND THEY DO NOT INTERLEAVE.
 *
 * `GO TO` is a destination, `DO` is a verb, and 06 is firm about keeping them apart: in a flat list,
 * "Open Devices" sits between "Start a device" and "Release your device", so Enter becomes a
 * keystroke you have to READ before pressing. Separated, the shape of the list tells you which kind
 * of thing you are about to do before you have read a word of it.
 *
 * Destinations first, because they are the safe half — an accidental Enter navigates rather than
 * allocating hardware.
 */
// The third is somebody else's sessions, offered to an owner or admin and kept apart from yours (#355).
const PALETTE_GROUPS = ['Go to', 'Do', 'Organisation (admin)'];

function renderPalette() {
  const items = paletteMatches();
  if (state.palIndex >= items.length) state.palIndex = Math.max(0, items.length - 1);
  const ul = $('palette-list');

  if (!items.length) {
    ul.replaceChildren(h('li', null, empty('Nothing matches that.', 'Try a device name, a session id, or a verb like "start".')));
    return;
  }

  // `items` is ALREADY in this order — see `paletteMatches`. Walking the groups here only decides
  // where the headings go; it never reorders anything, so `indexOf` below is the same index the
  // arrow keys move through.
  const rows = [];
  for (const group of PALETTE_GROUPS) {
    const inGroup = items.filter((c) => c.group === group);
    if (!inGroup.length) continue;
    rows.push(h('li', { class: 'cmd-group' }, h('p', { class: 'micro', text: group.toUpperCase() })));
    for (const c of inGroup) {
      const i = items.indexOf(c);
      rows.push(h('li', null,
        h('button', {
          class: `cmd ${i === state.palIndex ? 'is-sel' : ''}`.trim(),
          type: 'button',
          onclick: () => { closeOverlays(); c.run(); },
        },
          h('span', { class: 'glyph' }, c.frame ? deviceThumb(c.frame, 22) : icon(c.icon, 14)),
          h('span', { class: 'cmd-label', text: c.label }),
          // The free count, or the geometry, inline on the result itself. 06's reason: the top
          // result is an ACTION, so Enter has to be a safe keystroke — and it is only safe if what
          // you get is on the row you are about to press.
          c.note ? h('span', { class: 'cmd-note mono', text: c.note }) : null,
        )));
    }
  }
  ul.replaceChildren(...rows);
  // Group headings make the list taller than it was, so the selection can now walk off the bottom
  // of a scrolling palette. `nearest` rather than `center`, which would jump the list on every
  // keystroke.
  ul.querySelector('.cmd.is-sel')?.scrollIntoView({ block: 'nearest' });
}

function openPalette() {
  rememberOpener();
  state.palIndex = 0;
  $('palette-input').value = '';
  $('palette').hidden = false;
  $('scrim').hidden = false;
  renderPalette();
  $('palette-input').focus();
}

$('palette-btn').addEventListener('click', openPalette);
$('palette-input').addEventListener('input', () => { state.palIndex = 0; renderPalette(); });
$('palette-input').addEventListener('keydown', (e) => {
  const items = paletteMatches();
  if (e.key === 'ArrowDown') { e.preventDefault(); state.palIndex = Math.min(state.palIndex + 1, items.length - 1); renderPalette(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); state.palIndex = Math.max(state.palIndex - 1, 0); renderPalette(); }
  else if (e.key === 'Enter') { e.preventDefault(); const c = items[state.palIndex]; if (c) { closeOverlays(); c.run(); } }
});

/* ---------------------------------------------------------------------------- keyboard */

/**
 * The keyboard layer.
 *
 * Every handler bails on events originating in a field — otherwise typing "r" into the palette
 * filter would arm a device release, which is exactly the class of accident this console must not
 * have. `S` (screenshot) and `L` (logcat) from the design are absent: there is nothing to bind them
 * to.
 */
let gPending = 0;
// `r` was already Sessions when Runs arrived, and rebinding it would have broken the one shortcut
// people here use most. `u` is what "run" has left once r, n and s are taken.
/**
 * `G` then a letter. THE THREE MERGED ROUTES KEEP THEIR LETTERS — `d`, `r` and `q` still resolve,
 * through `parseHash`, onto the Fleet lens that used to be that page. A shortcut somebody has in
 * their fingers is not a thing to reclaim for tidiness.
 */
const G_ROUTES = { f: 'fleet', d: 'devices', a: 'apps', r: 'sessions', u: 'runs', e: 'ai', q: 'queue', h: 'health', l: 'launch', g: 'agents', n: 'tunnels', t: 'team', s: 'settings', i: 'infra' };

/**
 * Is this keystroke meant for something that takes typing, rather than for the console?
 *
 * THE DEVICE SCREEN COUNTS, and leaving it out was a real bug. A focused `<video>` is not an INPUT,
 * a TEXTAREA or a SELECT, so every character typed at a live device also ran the console's
 * single-letter shortcuts: an email address contains `r` (release), `s` (screenshot), `l` (logcat)
 * and `g`+letter (navigate away). The first of those to fire moved focus off the video and the rest
 * of the typing vanished, which read as "the keyboard does not work".
 *
 * `live.js` also stops propagation at the source. Both exist deliberately: that one is the fix,
 * this one is the guard for any future path that reaches the device without going through it.
 */
function inField(e) {
  const t = e.target;
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) return true;
  // The mirrored device: anything typed here belongs to Android, not to this page.
  return t.classList.contains('dev-video');
}

/**
 * THE CONSOLE'S KEYBOARD. Named and exported so a test can press a key: the DOM shim keeps no
 * document listeners, and a shortcut nobody can press in a test is one nobody knows still works.
 */
export function onKeydown(e) {
  /**
   * ESCAPE CLOSES THE NEAREST THING, ONE PER PRESS: an overlay, then the run page's menu, then its
   * panel — and only then does it leave the run for the list (2026-09-27, proposal 4).
   */
  if (e.key === 'Escape') {
    if (!$('palette').hidden || dialogOpen) { closeOverlays(); return; }
    if (state.ai.menu) { state.ai.menu = null; render(); return; }
    if (state.ai.panel && state.route.name === 'airun') { closeAiPanel(); return; }
    if (state.route.name === 'airun' && !inField(e)) { go(state.ai.listHash || '#/ai'); return; }
    closeOverlays();
    return;
  }
  if (e.key === 'Tab' && trapFocus(e)) return;
  if (!state.me) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if ($('palette').hidden) openPalette(); else closeOverlays();
    return;
  }
  if (inField(e) || e.metaKey || e.ctrlKey || e.altKey) return;

  const k = e.key.toLowerCase();

  if (Date.now() - gPending < 900 && G_ROUTES[k]) {
    gPending = 0;
    e.preventDefault();
    go(`#/${G_ROUTES[k]}`);
    return;
  }
  if (k === 'g') { gPending = Date.now(); return; }
  gPending = 0;

  // The AI run page (proposal 4): ← and → walk its screens, J and K the runs either side of it —
  // older and newer, in the order of the list it was opened from.
  if (state.route.name === 'airun') {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      aiStepBy(e.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (k === 'j' || k === 'k') {
      const next = aiNeighbours(state.route.id)[k === 'j' ? 'older' : 'newer'];
      if (next) { e.preventDefault(); go(`#/ai/${next.id}`); }
      return;
    }
  }

  // Release, only from the cockpit and only for a session that holds a device — the same guard the
  // button has, because a shortcut that is more powerful than the control it mirrors is a trap.
  if (k === 'r' && state.route.name === 'cockpit') {
    const sess = state.sessions.find((s) => s.id === state.route.id);
    if (sess && LIVE_SESSION_STATES.has(sess.state) && sess.deviceId) { e.preventDefault(); askRelease(sess); }
  }

  /**
   * THE DOCK'S TABS — L, S, E, I (ADR-0041). `S` used to take a screenshot and `L` to pause the
   * stream; both are still a control and a palette command. Only a tab the device actually has is
   * reachable, so `I` on a device without ui-hierarchy does nothing rather than opening a panel
   * that can never fill.
   */
  if (state.route.name === 'cockpit') {
    const tab = { l: 'logs', s: 'steps', e: 'evidence', i: 'inspector' }[k];
    if (tab && dockTabs(deviceById(state.detail?.deviceId)).some((t) => t.key === tab)) {
      e.preventDefault();
      setDockTab(tab);
    }
  }
}
document.addEventListener('keydown', onKeydown);

/* ---------------------------------------------------------------------------- render */


/* ---------------------------------------------------------------------------- organisation */

/** Owner and admin may change access; a member may look. Mirrors `requireOrgAdmin` on the server. */
function isOrgAdmin() { return state.me?.role === 'owner' || state.me?.role === 'admin'; }

/**
 * A screen that needs `state.org` renders a skeleton on first paint and fills in.
 *
 * The alternative — awaiting the fetch before rendering — leaves the person looking at the previous
 * screen while a request is in flight, which reads as a dead click.
 */
function orgGate() {
  if (state.org.loaded) return null;
  void refreshOrg().then(render).catch((e) => toast('Could not load the organisation', e.message, 'bad'));
  return h('p', { class: 'empty' }, h('strong', { text: 'Loading…' }));
}

/**
 * The same skeleton-then-fill rule as `orgGate`, over the enrollment list.
 *
 * Its own gate rather than reusing `orgGate`, because this screen needs neither members nor API
 * keys — loading them to render a pairing box would be two requests for data nothing on the page
 * shows.
 */
function pairGate() {
  if (state.pair.loaded) return null;
  void refreshPairings().then(render).catch((e) => toast('Could not load paired machines', e.message, 'bad'));
  return h('p', { class: 'empty' }, h('strong', { text: 'Loading…' }));
}

function roleBadge(role) {
  return h('span', { class: `pill ${role === 'owner' ? 'accent' : ''}`.trim(), text: role });
}

/* ---------------------------------------------------------------------------- agents (ADR-0014) */

/**
 * Pair a machine — the console half of the device authorization grant.
 *
 * The agent shows a code; somebody signed in here types it. THE ORG COMES FROM THIS SESSION, never
 * from anything the agent said, which is the whole reason the code travels in this direction: it
 * proves possession of a machine and nothing else, and the identity it is attached to is the
 * identity of whoever is looking at this screen.
 *
 * TWO STEPS ON PURPOSE. Inspect names the machine; approving is a separate press. The flow's one
 * genuine weakness is a person talked into typing a code that was sent to them, and the only
 * defence is showing them what they are about to admit before they admit it.
 */
/**
 * TUNNELS — how a device on this farm reaches a host on YOUR network (migration 052, ADR-0037).
 *
 * WHY THIS SCREEN EXISTS AT ALL, given that nothing on it creates anything. A tunnel appears when
 * somebody runs the client, and there is deliberately no button here that makes one — a tunnel that
 * existed in a database and nowhere else would be a promise the product cannot keep, and a suite
 * that named it would allocate a device, install a build and then fail every request.
 *
 * What this page answers is the three questions a socket cannot: WHICH tunnels this org has (so
 * "mine is down" is distinguishable from "I never had one"), WHAT each may reach (a tunnel is a
 * hole in somebody's network and the shape of the hole is worth showing), and WHETHER anything is
 * going through them.
 */
function screenTunnels() {
  const t = state.tunnels;
  if (!t.loaded && !t.loading) void loadTunnels();
  const admin = isOrgAdmin();

  const rows = t.items;
  const live = rows.filter((x) => x.connected).length;

  const list = card('Tunnels', {
    aside: h('span', { class: 'caption', text: !t.loaded
      ? 'loading…'
      : `${rows.length} known, ${live} connected` }),
  },
    !t.loaded
      ? h('p', { class: 'caption', text: 'Loading…' })
      : rows.length
        ? h('div', { class: 'stack' }, rows.map((x) => h('div', { class: 'inset row between fit' },
            h('div', { class: 'stack tight shrink' },
              h('span', { class: 'row tight' },
                h('code', { class: 'mono', text: x.name }),
                /**
                 * `connected` COMES FROM THE LIVE SOCKET, never from a recent timestamp. Those
                 * differ during exactly the incident somebody opens this page for, and a page that
                 * inferred "up" from a stale-window would show green for the whole window in which
                 * every request through it was failing.
                 */
                x.connected ? pill('connected', 'ok', { live: true }) : pill('not connected', '', { dot: false })),
              h('p', { class: 'caption', text: [
                x.client ? `on ${x.client}` : null,
                x.connected
                  ? `up since ${when(x.connectedAt)}`
                  : (x.lastSeenAt ? `last seen ${when(x.lastSeenAt)}` : 'never connected'),
                x.requests ? `${x.requests} request${x.requests === 1 ? '' : 's'}` : null,
              ].filter(Boolean).join(' \u00b7 ') }),
              // WHAT IT MAY REACH, on the row. This is the whole security story of the feature and
              // it belongs where a person looking at the tunnel can read it, not behind a click.
              h('p', { class: 'caption' },
                h('span', { class: 'micro', text: 'may reach ' }),
                h('span', { class: 'mono', text: (x.allow || []).length
                  ? x.allow.map((r) => `${r.host}${r.port ? `:${r.port}` : ''}`).join(', ')
                  : 'nothing — this client declared no rules' })),
            ),
            admin
              ? btn('Forget', 'tiny ghost', () => askForgetTunnel(x),
                  { title: 'Removes the record and drops the connection' })
              : null,
          )))
        : empty('No tunnels yet.',
            'Run the client on a machine that can reach your staging environment, and it appears here.'),
  );

  return [
    pageHead([{ label: 'Organisation' }], 'Tunnels',
      'How a device on this farm reaches a host on your own network'),
    h('div', { class: 'split' },
      h('div', { class: 'content' }, list),
      h('div', { class: 'rail' },
        card('Start one', {},
          h('p', { class: 'caption' },
            'Run this on a machine that can already reach your staging environment. It dials out '
            + '\u2014 nothing listens, and no inbound port is opened.'),
          copyrow(tunnelCommand(), 'Copy'),
          cliNeedsLine(),
          h('p', { class: 'caption mt-md' },
            'Then set ', h('code', { class: 'mono', text: 'mfarm:tunnel' }),
            ' to the name in your capabilities, and the device\u2019s traffic goes through it.'),
        ),
        /**
         * THE SENTENCE THAT MAKES THE FEATURE HONEST, on the page rather than only in an ADR. A
         * person deciding whether to run this needs to know where the boundary is enforced, and the
         * answer — on their machine, by them — is the reason it is safe to run at all.
         */
        card('Where the limit lives', {},
          h('p', { class: 'caption' },
            'The '
            , h('code', { class: 'mono', text: '--allow' })
            , ' rules are enforced by the client on YOUR machine, not by this farm. MFARM cannot '
            + 'know which of your hosts is a staging server and which is a database, so the '
            + 'program you started is the one that refuses \u2014 and the default is deny.'),
          h('p', { class: 'caption mt-sm' },
            'A device only reaches a tunnel while it is holding a session for this organisation. '
            + 'Between tenants it reaches nothing at all.'),
        ),
      ),
    ),
  ];
}

/** Forget a tunnel: the record and the live socket, together. */
function askForgetTunnel(t) {
  confirmDialog({
    title: `Forget "${t.name}"?`,
    lead: t.connected
      ? 'It is connected right now, so this also drops it.'
      : 'It is not connected. This removes the record.',
    removes: [
      'the record of this tunnel and what it was allowed to reach',
      t.connected ? 'the connection it is holding, immediately' : 'nothing else — it is already gone',
    ],
    // The honest caveat, because a person pressing this may believe it is a revocation and it is
    // not. The API key is the actual control.
    // The honest caveat, because a person pressing this may believe it is a revocation and it is
    // not. The running client STOPS — it is told this was a refusal rather than a fault, so it does
    // not reconnect — but nothing prevents somebody starting it again. The API key is the control.
    keeps: 'The running client stops. Whoever holds the API key can start it again \u2014 to prevent '
      + 'that, revoke the key in Settings.',
    confirm: 'Forget it',
    onConfirm: async () => {
      try {
        await api(`/v1/tunnels/${encodeURIComponent(t.name)}`, { method: 'DELETE' });
        toast('Tunnel forgotten', `"${t.name}" is no longer routing.`, 'ok');
        state.tunnels = { items: [], loaded: false, loading: false };
        await loadTunnels();
      } catch (e) {
        toast('Could not forget that tunnel', e.message, 'bad');
      }
      render();
    },
  });
}

async function loadTunnels() {
  if (state.tunnels.loading) return;
  state.tunnels = { ...state.tunnels, loading: true };
  try {
    const out = await api('/v1/tunnels');
    state.tunnels = { items: out.tunnels || [], loaded: true, loading: false };
  } catch {
    // Loaded-with-nothing rather than left unloaded: an unloaded screen re-fetches on every render,
    // so a failing endpoint would put this console into a request loop.
    state.tunnels = { items: [], loaded: true, loading: false };
  }
  scheduleRender();
}

/* ---------------------------------------------------------------------------- AI testing */

/**
 * AI TESTING — describe a test in plain English, and a real device does it (ADR-0043, C5).
 *
 * THE SELLABLE SURFACE FOR PEOPLE WHO DO NOT WRITE APPIUM. Everything else in this console assumes a
 * suite; this is the one screen where the test IS the sentence somebody types. So it leads with the
 * text box and the price, and it says plainly what an AI run is not — a CI gate — because a
 * non-deterministic verdict presented like a scripted one is how a team stops trusting both.
 *
 * NO PRICE IS WRITTEN HERE. Every rupee on this screen comes from `GET /v1/ai/pricing`, which reads
 * the constant the server bills from (`ai/pricing.ts`), so the quote and the meter cannot disagree.
 */

const AI_ACTIVE = new Set(['queued', 'running']);

/** The list's filters. "No verdict" is `error` AND `cancelled`: neither says anything about the app. */
const AI_FILTERS = [['all', 'All'], ['active', 'In progress'], ['passed', 'Passed'], ['failed', 'Failed'], ['explored', 'Explored'], ['bug', 'Known bug'], ['fixed', 'Fixed'], ['error', 'No verdict']];
function aiFilterMatches(k, r) {
  if (k === 'active') return AI_ACTIVE.has(r.status);
  if (k === 'error') return r.status === 'error' || r.status === 'cancelled';
  return k === 'all' || r.status === k;
}

/** Regions with devices of this platform — what a run for it can actually be given. */
function aiRegionsFor(platform) {
  return [...new Set(state.devices.filter((x) => x.platform === platform).map((x) => x.region))].sort();
}

function aiStatusPill(r) {
  if (r.status === 'passed') return pill('passed', 'ok');
  if (r.status === 'failed') return pill('failed', 'bad');
  // A bug kept as a test (E4.1): still there is a known bug, not a failure of the build — gone is fixed.
  if (r.status === 'bug') return pill('known bug', 'warn', { title: r.summary || 'The known bug this test keeps is still there' });
  if (r.status === 'fixed') return pill('fixed', 'ok', { title: r.summary || 'The known bug this test keeps is gone; it is a guard now' });
  // `error` is not `failed`, and the difference is the whole trust story: failed is the agent's
  // verdict on the APP; error is that no verdict was reached. Different words, different colours.
  if (r.status === 'error') return pill('no verdict', 'warn', { title: aiStopText(r) });
  if (r.status === 'cancelled') return pill('cancelled', '', { dot: false });
  // An exploration never passes or fails (E2.3): it ends with what it found, and the persona's score.
  // A crawl (E3.3) maps the app: a robot's, with nothing to score.
  if (r.status === 'explored' && r.mode === 'crawl') {
    return pill('mapped', '', { title: ['Mapped by the crawler', r.stopReason ? aiStopText(r) : null].filter(Boolean).join('. ') });
  }
  if (r.status === 'explored') {
    return pill(r.score ? `explored · ${r.score}/10` : 'explored', '', {
      title: [r.persona?.name ? `Explored as ${r.persona.name}` : 'Explored', r.stopReason ? aiStopText(r) : null].filter(Boolean).join('. '),
    });
  }
  if (r.status === 'running') return pill(r.cancelRequested ? 'stopping' : 'running', 'ok', { live: true });
  return pill('queued', '', { live: true });
}

/** Why a run ended without a verdict, in words. The stop reasons are the runner's, one for one. */
function aiStopText(r) {
  // A provider's usage cap is not an outage. "Could not be reached" sent a person looking for one.
  if (r.stopReason === 'model_error' && aiRateLimited(r.summary)) return 'The AI model provider\u2019s usage limit was reached.';
  return ({
    budget: 'Stopped: the monthly AI budget would have been exceeded by the next step.',
    step_cap: r.status === 'explored' ? `Ended when its ${r.stepCap} AI turns ran out.` : `Stopped after ${r.stepCap} AI turns without reaching a verdict.`,
    no_action: 'The agent stopped choosing actions.',
    looped: 'Stopped: twelve turns in a row showed nothing this run had not already seen.',
    // E4.5: the phone could not be set up, so the persona never started. The summary says which part.
    setup_failed: r.summary || 'The setup could not be applied, so the persona never started.',
    // ADR-0066: the runner's own words say which pool, and how many of its accounts could be used.
    no_account: r.summary || 'Every test account it needed stayed in use by other runs.',
    // ADR-0068: a release check that could not judge a screen. Its summary names which, and why.
    not_judged: r.summary || 'The release check could not judge every screen.',
    model_refused: 'The model declined this task.',
    model_error: 'The model could not be reached.',
    device_lost: 'The device stopped answering during the run.',
    no_device: 'No device could be given to this run.',
    interrupted: 'The farm restarted while this run was in progress.',
    not_configured: 'AI is not configured on this farm.',
    cancelled: 'Cancelled.',
  })[r.stopReason] || r.summary || 'Ended without a verdict.';
}

/**
 * WHAT THE SERVER RECORDED, in words a person can act on — beside the headline, never instead of it.
 *
 * Found on the farm 2026-09-26: a run stopped on the model provider's DAILY token cap, the server
 * wrote the cap and "try again in 6m" into the summary, and the page said only "The model could not
 * be reached." — so the person saw a run that had apparently died for no reason.
 */
function aiStopDetail(r) {
  const s = String(r.summary || '');
  if (!s) return null;
  if (r.stopReason === 'model_error' && aiRateLimited(s)) {
    const daily = /per day|\bTPD\b|\bRPD\b/i.test(s) ? ' — today’s allowance is used up' : '';
    const secs = aiRetrySeconds(s);
    // The server's own time when it gave one (ADR-0044: "tried again at <ISO>"), else the provider's
    // "try again in 6m" anchored to when the run stopped — "wait 6 minutes" read hours later is a lie.
    const stated = /tried again at (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(s);
    let then = 'Start the run again in a few minutes.';
    if (stated || secs !== null) {
      const at = stated ? new Date(stated[1]) : new Date(new Date(r.endedAt || r.createdAt).getTime() + secs * 1000);
      const clockAt = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      then = at.getTime() <= Date.now()
        ? `It asked to wait until ${clockAt}, which has passed — you can start the run again now.`
        : `It asked to wait until ${clockAt}${stated ? '' : ` (${aiWaitWords(secs)})`}; start the run again after that.`;
    }
    return `The provider is rate-limiting this farm’s AI key${daily}. ${then} Nothing was billed for the step that could not run.`;
  }
  return s === aiStopText(r) ? null : s;
}

const aiRateLimited = (s) => /\b429\b|rate limit/i.test(String(s || ''));

/** "Please try again in 6m0.288s" → 360. Null when the provider named no time. */
function aiRetrySeconds(s) {
  const m = /try again in\s+(?:(\d+)h)?\s*(?:(\d+)m(?!s))?\s*(?:([\d.]+)s)?/i.exec(s);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

function aiWaitWords(secs) {
  if (secs < 90) return `about ${Math.max(1, Math.round(secs))} seconds`;
  const mins = Math.round(secs / 60);
  return mins < 90 ? `about ${mins} minutes` : `about ${Math.round(mins / 60)} hours`;
}

/**
 * A STEP THAT DID NOT WORK, as opposed to a verdict of "failed". The runner writes a step's own
 * failure as `failed: <why>`; `finish(passed=false)` writes the bare word, and that is the run's
 * answer about the APP, not a step going wrong — the two used to be drawn the same.
 */
/** Why a saved route's replay stopped (E4.4), by the kind `replay-stop.ts` gives it. */
const AI_REPLAY_STOP = {
  crash: 'the app had crashed', anr: 'the app was not responding', app_gone: 'the app was not running',
  other_app: 'another app was in front', keyboard: 'the keyboard was up', renamed: 'the element is there under another name',
  missing: 'the element was not on the screen', failed: 'the step did not work', refused: 'the policy refused the step',
  not_expected: 'the expected text was not on the screen',
};

const aiStepFailed = (s) => /^failed:/.test(String(s?.result || ''));

/** What the agent touched, by the words on the screen — "Display", not "element [22]". */
function aiTargetName(action) {
  const t = action?.target;
  const name = t && (t.text || t.label || t.id);
  if (!name) return null;
  const v = String(name);
  return v.length > 40 ? `${v.slice(0, 40)}…` : v;
}

/**
 * The step's headline. `failed` changes the verb: "Typed “x”" over an error saying the text never
 * arrived told a person the opposite of what happened (the farm's first typing runs, 2026-09-26).
 */
function aiActionText(action, failed = false) {
  if (!action) return 'Planned the checkpoints';
  const i = action.input || {};
  const name = aiTargetName(action);
  const said = (done, tried) => (failed ? tried : done);
  switch (action.tool) {
    case 'tap_element': return name
      ? said(`Tapped “${name}”`, `Tried to tap “${name}”`)
      : said(`Tapped element [${i.index}]`, `Tried to tap element [${i.index}]`);
    case 'tap_point': return said(`Tapped at ${i.x}, ${i.y}`, `Tried to tap at ${i.x}, ${i.y}`);
    case 'type_text': {
      const text = `“${String(i.text ?? '').slice(0, 60)}”${name ? ` into “${name}”` : ''}`;
      return said(`Typed ${text}${i.submit ? ' and pressed Enter' : ''}`, `Tried to type ${text}`);
    }
    case 'scroll': return said(`Scrolled ${i.direction}`, `Tried to scroll ${i.direction}`);
    case 'press_key': return said(`Pressed ${i.key}`, `Tried to press ${i.key}`);
    case 'launch_app': return said(`Opened ${i.app_id}`, `Tried to open ${i.app_id}`);
    case 'wait': return `Waited ${i.seconds}s`;
    case 'finish': return i.passed ? 'Concluded: passed' : 'Concluded: failed';
    case 'report_issue': return said(`Reported${i.severity ? ` (${i.severity})` : ''}: “${String(i.title ?? '').slice(0, 120)}”`,
      `Tried to report “${String(i.title ?? '').slice(0, 120)}”`);
    case 'end_exploration': return `Ended the exploration${Number.isInteger(i.score) ? ` — ${i.score}/10` : ''}`;
    // One try at a reported problem (E4.2), in the persona's words.
    case 'record_try': return said(`Tried it${i.happened ? ` — ${AI_REPRODUCED[i.happened]?.[0] || i.happened}` : ''}: “${String(i.what ?? '').slice(0, 120)}”`,
      `Tried to record a try: “${String(i.what ?? '').slice(0, 120)}”`);
    // What was done to the phone before the first step (E4.5).
    case 'setup': return i.permissions ? `Set up: granted ${i.permissions.map((p) => String(p).replace('android.permission.', '')).join(', ')}`
      : i.file ? `Set up: put ${i.file} in Download` : i.deepLink ? `Set up: opened ${i.deepLink}` : i.test ? 'Set up: signed in with a saved test, no AI' : 'Set up';
    case 'replay_stopped': return `Replay stopped${Number.isInteger(i.step) ? ` at step ${i.step}` : ' at the end'}: ${AI_REPLAY_STOP[i.kind] || i.kind}`
      + (i.renamed ? ` — “${i.renamed.was}” is now “${i.renamed.now}”` : '');
    default: return action.tool;
  }
}

/**
 * The model's reasoning, minus markup meant for a parser. Some models write their tool call into the
 * prose as well as making it (Qwen: `<tool_call><function=launch_app>…`), and the plan step showed a
 * page of XML to the person reading it.
 */
function aiThought(text) {
  return String(text || '')
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/g, '')
    .replace(/<\/?(?:function|parameter)(?:=[^>]*)?>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The build a run is about. `appRef` is a build id, or `<package>@latest` for a saved test — which
 * resolves to the newest build of that package the library holds (`/v1/apps` is newest first).
 */
function aiBuildOf(ref) {
  if (!ref) return null;
  const byId = state.apps.find((a) => a.id === ref);
  if (byId) return byId;
  const m = /^(.+)@latest$/.exec(ref);
  return m ? state.apps.find((a) => a.packageName === m[1]) || null : null;
}

const aiBuildLabel = (a) => `${a.label || a.packageName} ${a.versionName || ''}`.trim();

/** Who or what started a run, as a sentence fragment. An API key has no person to name. */
function aiStartedBy(r) {
  if (r.trigger === 'upload') return `a new build${r.test ? ` — ${r.test.name}` : ''}`;
  if (r.trigger === 'mission') return `a smoke-test mission${r.test ? ` — ${r.test.name}` : ''}`;
  if (r.test) return `saved test “${r.test.name}”${r.createdBy ? ` (${r.createdBy})` : ''}`;
  return r.createdBy || 'an API key';
}

function aiMoney(n) {
  const cur = state.ai.pricing?.currency || '';
  return `${cur}${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

/* ----------------------------------------------- the AI testing page, redesigned (2026-09-27) */

/**
 * THREE SECTIONS, THE LIST FIRST (proposal 2).
 *
 * The page used to be one column — the form, then the saved tests, then the runs — so the list began
 * about 770px down, and a person who opened a run and pressed Back landed on an empty text box. The
 * list is what people come back to, so it is the page; the form and the saved tests are a click away.
 *
 * IN THE URL, like Infrastructure's sections — `#/ai`, `#/ai/new`, `#/ai/tests` — so each one can be
 * linked, bookmarked, and reached with the browser's own Back.
 */
const AI_SECTIONS = [['runs', 'Runs'], ['new', 'New run'], ['explore', 'Explore'], ['tests', 'Saved tests'], ['secrets', 'Secrets'], ['personas', 'Personas'], ['missions', 'Missions'], ['approvals', 'Approvals']];

/** How many runs the list asks for. The search reads these, so the page says when it is only these. */
const AI_LIST_LIMIT = 100;

/**
 * THE LIST'S FILTERS LIVE IN THE URL (proposal 5) — `#/ai?status=failed&q=login` — and nowhere else,
 * so Back, Forward, a reload and a pasted link all show the same list. The run page reads the list it
 * was opened from (`listHash`), which is what makes Newer and Older walk the runs the person was
 * looking at rather than every run there is.
 */
function aiListFilter() {
  const onList = state.route.name === 'ai' && (state.route.lens || 'runs') === 'runs';
  const q = (onList ? state.route.intent : parseHash(state.ai.listHash || '#/ai').intent) || {};
  return {
    status: AI_FILTERS.some(([k]) => k === q.status) ? q.status : 'all',
    q: String(q.q || ''),
    test: String(q.test || ''),
    build: String(q.build || ''),
  };
}

/**
 * A filter changed. The address is REPLACED, never pushed: a filter is a way of looking at the page,
 * not a page, and pushing made Back step through every chip pressed and every letter typed before it
 * ever left the list.
 */
function setAiList(patch) {
  const f = { ...aiListFilter(), ...patch };
  const qs = new URLSearchParams();
  if (f.status && f.status !== 'all') qs.set('status', f.status);
  if (f.q) qs.set('q', f.q);
  if (f.test) qs.set('test', f.test);
  if (f.build) qs.set('build', f.build);
  const query = qs.toString();
  history.replaceState(null, '', `#/ai${query ? `?${query}` : ''}`);
  setRoute();
  render();
}

function aiMatches(r, f) {
  if (f.test === 'none' && r.test) return false;
  if (f.test && f.test !== 'none' && r.test?.id !== f.test) return false;
  if (f.build && r.appRef !== f.build) return false;
  if (f.q && !`${r.prompt} ${r.test?.name || ''}`.toLowerCase().includes(f.q.toLowerCase())) return false;
  return true;
}

/** Every run the filters let through, newest first — the order Newer and Older walk. */
function aiFiltered(f = aiListFilter()) {
  return state.ai.runs.filter((r) => aiMatches(r, f) && aiFilterMatches(f.status, r));
}

/**
 * The list as SHOWN: runs still moving are pinned above the rest (proposal 10). The run somebody just
 * started is the one they are watching, and under "newest first" alone it could sit below a batch of
 * runs a new upload queued a second later.
 */
function aiShownRuns(f = aiListFilter()) {
  const hits = aiFiltered(f);
  return [...hits.filter((r) => AI_ACTIVE.has(r.status)), ...hits.filter((r) => !AI_ACTIVE.has(r.status))];
}

/** A build as a filter names it. A saved test's `<package>@latest` is "the newest build" of it. */
function aiRefLabel(ref) {
  const b = aiBuildOf(ref);
  const latest = /^(.+)@latest$/.exec(String(ref));
  if (latest) return `${b ? (b.label || b.packageName) : latest[1]} · newest build`;
  return b ? aiBuildLabel(b) : 'a build no longer in the library';
}

const aiOneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

/** `text` in at most `max` characters, cut at a word where one is near. */
function aiClip(text, max) {
  const one = aiOneLine(text);
  if (one.length <= max) return one;
  const cut = one.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

/** How far a run has got, in the words the list and the run page share. */
function aiProgress(r) {
  if (r.status === 'queued') return 'waiting to start';
  if (AI_ACTIVE.has(r.status)) return `step ${r.steps} of up to ${r.stepCap}`;
  return `${r.steps} step${r.steps === 1 ? '' : 's'}`;
}

function screenAi() {
  const ai = state.ai;
  if (!ai.loaded && !ai.loading) void loadAiRuns();
  if (!ai.pricing && !ai.pricingLoading) void loadAiPricing();
  if (!ai.testsLoaded && !ai.testsLoading) void loadAiTests();
  const section = AI_SECTIONS.some(([k]) => k === state.route.lens) ? state.route.lens : 'runs';
  // The form lists them too, so a person can write `{{PIN}}` without leaving it.
  if ((section === 'secrets' || section === 'new') && !ai.secrets.loaded && !ai.secrets.loading) void loadAiSecrets();
  if ((section === 'secrets' || section === 'new') && !ai.accountPools.loaded && !ai.accountPools.loading) void loadAccountPools();
  if (section === 'secrets' && !ai.secureScreens.loaded && !ai.secureScreens.loading) void loadSecureScreens();
  if (section === 'missions' && !ai.missions.loaded && !ai.missions.loading) void loadMissions();
  if ((section === 'personas' || section === 'explore') && !ai.personas.loaded && !ai.personas.loading) void loadAiPersonas();
  if (section === 'explore') {
    const sc = ai.schedules || { loaded: false, loading: false };
    if (!sc.loaded && !sc.loading) void loadExploreSchedules();
    const build = aiExploreBuild();
    const f = ai.explore.findings;
    if (build && (f.build !== build || (!f.loaded && !f.loading))) void loadAiFindings(build);
    const m = ai.explore.map;
    if (build && (m.build !== build || (!m.loaded && !m.loading))) void loadAiScreenMap(build);
  }
  // Every AI lens reads the queue: the Approvals tab counts what waits, and the mission page shows
  // what waits on its own runs. A count read once and never again would show an expired approval.
  if (!ai.approvals.loaded && !ai.approvals.loading) void loadApprovals();
  if (section !== 'missions') closeMissionStream();
  const off = Boolean(ai.pricing && ai.pricing.configured === false);
  const moving = ai.runs.filter((r) => AI_ACTIVE.has(r.status)).length;
  const b = ai.pricing?.budget;

  return [
    pageHead([{ label: 'Farm' }], 'AI testing',
      'Describe a test in plain English. A real device does it, and you get the recording, the log and every step.'),
    h('div', { class: 'row tight mb-gap lensrow', role: 'tablist', 'aria-label': 'AI testing' },
      AI_SECTIONS.map(([key, label]) => h('button', {
        type: 'button', role: 'tab', 'aria-selected': String(section === key),
        class: `lens${section === key ? ' on' : ''}`,
        // Back to the list AS IT WAS LEFT: its filters are in the address it was left at.
        onclick: () => go(key === 'runs' ? (ai.listHash || '#/ai') : `#/ai/${key}`),
      },
        label,
        // A count only where it answers a question: what is moving, and how many tests there are.
        key === 'runs' && moving ? h('span', { class: 'lens-n', title: 'In progress', text: String(moving) }) : null,
        key === 'tests' && ai.testsLoaded && ai.tests.length ? h('span', { class: 'lens-n', text: String(ai.tests.length) }) : null,
        key === 'approvals' && ai.approvals.items.length ? h('span', { class: 'lens-n', title: 'Waiting for a person', text: String(ai.approvals.items.length) }) : null,
      ))),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        section === 'new' ? aiNewRun(off) : section === 'explore' ? aiExploreSection(off) : section === 'tests' ? aiTestsSection(off)
          : section === 'secrets' ? aiSecretsSection() : section === 'personas' ? aiPersonasSection() : section === 'missions' ? aiMissionsSection()
            : section === 'approvals' ? aiApprovalsSection() : aiRunsSection()),
      // The budget is the one side card that changes what somebody does next (proposal 19). "What
      // it is for" and the MCP pitch were the same paragraphs on every visit; they are under New run.
      h('div', { class: 'rail' }, b ? aiBudgetCard(b) : null)),
  ];
}

/**
 * A PIN OR A PASSWORD GOES IN AS ITS NAME (ADR-0045): under the task box, the org's secrets as
 * `{{NAME}}`s that add themselves to the task, and the way to save one. The model never sees a value.
 */
function aiSecretHint(off) {
  const s = state.ai.secrets;
  const pools = state.ai.accountPools;
  // A name a test-account pool supplies is written the same way; each run leases its own account (ADR-0066).
  const names = [...(s.loaded ? s.items.map((x) => x.name) : []), ...(pools.loaded ? pools.items.flatMap((p) => p.names) : [])];
  return h('p', { class: 'caption mt-xs row wrap tight' },
    h('span', { text: names.length
      ? 'A PIN or a password? Write its name — the model never sees the value:'
      : 'A PIN or a password? Save it as a secret and write {{PIN}} here — the model never sees the value.' }),
    ...names.map((n) => btn(`{{${n}}}`, 'tiny ghost mono', () => {
      const p = state.ai.draft.prompt;
      state.ai.draft = { ...state.ai.draft, prompt: `${p}${p && !/\s$/.test(p) ? ' ' : ''}{{${n}}}` };
      render();
    }, { disabled: off, title: `Add {{${n}}} to the task` })),
    btn(names.length ? 'Secrets' : 'Save one', 'tiny', () => go('#/ai/secrets')));
}

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,39}$/;

/**
 * THE ORG'S SECRETS (ADR-0045). Names go out; values only come in. There is no way to see a value
 * again — not here, not through the API — so "Replace" asks for it afresh, and a secret that no
 * longer opens (the farm's signing key was rotated) says so, before a run finds out.
 */
function aiSecretsSection() {
  const s = state.ai.secrets;
  const f = state.ai.secretForm;
  const form = card('Save a secret', {},
    h('p', { class: 'caption', text: 'A task names a secret as {{PIN}} and never holds it. The value is typed '
      + 'into the device where the agent types the name. The model is never shown it, and nothing shows it '
      + 'again — not this page, not the API. To change one, save it again.' }),
    h('div', { class: 'row wrap mt-sm' },
      h('div', { class: 'stack tight' },
        h('label', { class: 'micro', for: 'ai-secret-name', text: 'Name' }),
        h('input', {
          class: 'field mono', id: 'ai-secret-name', maxlength: '40', placeholder: 'PIN', autocomplete: 'off',
          spellcheck: 'false', value: f.name,
          oninput: (e) => {
            const v = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
            state.ai.secretForm = { ...state.ai.secretForm, name: v };
            if (e.target.value !== v) e.target.value = v;
          },
        })),
      h('div', { class: 'stack tight' },
        h('label', { class: 'micro', for: 'ai-secret-value', text: 'Value' }),
        h('input', {
          class: 'field', id: 'ai-secret-value', type: 'password', maxlength: '500', autocomplete: 'new-password',
          value: f.value,
          oninput: (e) => { state.ai.secretForm = { ...state.ai.secretForm, value: e.target.value }; },
        }))),
    f.name && !SECRET_NAME_RE.test(f.name)
      ? h('p', { class: 'caption warn-text mt-xs', text: 'A name starts with a letter: PIN, LOGIN_EMAIL.' })
      : null,
    h('p', { class: 'mt-sm' }, btn(f.busy ? 'Saving…' : 'Save', 'primary', () => void saveAiSecret(),
      { disabled: f.busy || !SECRET_NAME_RE.test(f.name) || !f.value })));

  const list = card('Saved secrets', { aside: s.loaded ? h('span', { class: 'caption', text: String(s.items.length) }) : null },
    !s.loaded
      ? h('p', { class: 'caption', text: 'Loading…' })
      : !s.items.length
        ? empty('No secrets yet.', 'Save a PIN or a password above, then write {{PIN}} in a task.')
        : h('div', { class: 'ai-rows' }, s.items.map((x) => h('div', { class: 'row between ai-secret-row' },
            h('div', { class: 'stack tight' },
              h('span', { class: 'mono', text: x.placeholder }),
              h('span', { class: 'caption', text: `Saved ${when(x.updatedAt)}${x.updatedBy ? ` by ${x.updatedBy}` : ''}` })),
            h('div', { class: 'row tight' },
              x.readable ? null : pill('cannot be read — save it again', 'warn', { dot: false }),
              btn('Replace', 'tiny', () => {
                state.ai.secretForm = { name: x.name, value: '', busy: false };
                render();
                setTimeout(() => $('ai-secret-value')?.focus(), 0);
              }),
              btn('Remove', 'tiny ghost', () => askRemoveAiSecret(x)))))));
  return [form, list, testAccountsCard(), releaseCheckCard()];
}

/**
 * One app's sensitive screens as a person writes them, one a line: `Name | deep link | words it shows`.
 * The words are optional. Answers the screens, or the first line that is wrong and why.
 */
export function screenLines(text) {
  const screens = [];
  const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
  for (const [i, line] of lines.entries()) {
    const [name = '', deepLink = '', shows = ''] = line.split('|').map((x) => x.trim());
    if (!name || !deepLink) return { screens: [], error: `Line ${i + 1}: write the screen's name, a |, then its deep link.` };
    if (!/^[a-z][a-z0-9+.-]{1,30}:\/\/\S+$/i.test(deepLink)) return { screens: [], error: `Line ${i + 1}: "${deepLink}" is not a deep link, such as pantry://card.` };
    screens.push({ name, deepLink, shows: shows || null });
  }
  if (screens.length > 30) return { screens: [], error: 'At most 30 screens per app.' };
  return { screens, error: null };
}

/**
 * THE RELEASE CHECK (ADR-0068, Arc P1-9). A staging build may let the farm capture its payment and
 * one-time-code screens; a release build must not. The screens are listed here, per app, and a check
 * opens each one by its deep link on a build and asks for a picture. No model; no picture kept.
 */
function releaseCheckCard() {
  const s = state.ai.secureScreens;
  const f = state.ai.releaseForm;
  const parsed = screenLines(f.lines);
  const appOk = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(f.app.trim());
  const listedFor = s.items.find((a) => a.appPackage === f.app.trim());
  return card('Release check: screens that must not be captured', { aside: s.loaded ? h('span', { class: 'caption', text: String(s.items.length) }) : null },
    h('p', { class: 'caption', text: 'A staging build may let the farm photograph its payment and one-time-code screens so they can '
      + 'be tested. A release build must not (FLAG_SECURE). List those screens here. The check opens each one by its deep link '
      + 'on the build you name and asks the phone for a picture. It fails if any screen can be captured. No model is used, '
      + 'and no picture is kept.' }),
    !s.loaded ? h('p', { class: 'caption', text: 'Loading…' })
      : !s.items.length ? empty('No screens listed yet.', 'Name an app below and list its sensitive screens.')
        : h('div', { class: 'ai-rows mt-sm' }, s.items.map((a) => h('div', { class: 'row between ai-secret-row' },
            h('div', { class: 'stack tight' },
              h('span', { class: 'mono', text: a.appPackage }),
              h('span', { class: 'caption', text: a.screens.map((x) => x.name).join(', ') })),
            btn('Edit', 'tiny', () => {
              state.ai.releaseForm = { ...state.ai.releaseForm, app: a.appPackage,
                lines: a.screens.map((x) => [x.name, x.deepLink, x.shows].filter(Boolean).join(' | ')).join('\n') };
              render();
            })))),
    h('div', { class: 'stack tight mt-md' },
      h('label', { class: 'micro', for: 'ai-release-app', text: 'App' }),
      h('input', { class: 'field mono', id: 'ai-release-app', maxlength: '255', placeholder: 'com.example.shop', autocomplete: 'off', spellcheck: 'false', value: f.app,
        oninput: (e) => { state.ai.releaseForm = { ...state.ai.releaseForm, app: e.target.value }; } }),
      h('label', { class: 'micro', for: 'ai-release-lines', text: 'Screens, one a line: name | deep link | words it shows (optional)' }),
      h('textarea', { class: 'field mono', id: 'ai-release-lines', rows: '4', spellcheck: 'false',
        placeholder: 'Saved card | shop://wallet/card | Saved card\nEnter code | shop://otp', value: f.lines,
        oninput: (e) => { state.ai.releaseForm = { ...state.ai.releaseForm, lines: e.target.value }; render(); } }),
      parsed.error ? h('p', { class: 'caption warn-text', text: parsed.error }) : null,
      h('p', {}, btn(f.busy ? 'Setting…' : 'Set screens', 'tiny', () => void saveSecureScreens(f.app.trim(), parsed.screens),
        { disabled: f.busy || !appOk || Boolean(parsed.error) })),
      h('label', { class: 'micro', for: 'ai-release-build', text: 'Check a build (its id, or package@version)' }),
      h('div', { class: 'row wrap' },
        h('input', { class: 'field mono', id: 'ai-release-build', maxlength: '300', placeholder: 'com.example.shop@2.4.0', autocomplete: 'off', spellcheck: 'false', value: f.build,
          oninput: (e) => { state.ai.releaseForm = { ...state.ai.releaseForm, build: e.target.value }; } }),
        btn(f.busy ? 'Starting…' : 'Run release check', 'primary tiny', () => void startReleaseCheck(f.build.trim()),
          { disabled: f.busy || !f.build.trim(), title: listedFor ? `Checks ${listedFor.screens.length} screens` : 'Save the app\'s screens first' }))));
}

/** Words for an account's state, from what the farm says of it: never a guess. */
export function accountStateWords(a) {
  if (a.heldBy) return { text: 'in use by a run', tone: 'info' };
  if (a.unreadable?.length) return { text: `${a.unreadable.map((n) => `{{${n}}}`).join(', ')} cannot be read — set again`, tone: 'warn' };
  if (a.missing?.length) return { text: `no value for ${a.missing.map((n) => `{{${n}}}`).join(', ')}`, tone: 'warn' };
  return { text: 'free', tone: 'ok' };
}

/**
 * TEST ACCOUNTS (ADR-0066): a pool supplies some secret names, with several accounts behind them.
 * A task writes {{LOGIN_EMAIL}} as for any secret, and each run leases one account of the pool, so
 * two runs at once never sign in as the same person. Values go in and are never shown again.
 */
function testAccountsCard() {
  const p = state.ai.accountPools;
  const pf = state.ai.poolForm;
  const af = state.ai.accountForm;
  const namesOf = (text) => [...new Set(String(text).split(/[\s,]+/).map((x) => x.trim().toUpperCase()).filter(Boolean))];
  const poolNames = namesOf(pf.names);
  const poolOk = SECRET_NAME_RE.test(pf.name) && poolNames.length >= 1 && poolNames.length <= 12 && poolNames.every((n) => SECRET_NAME_RE.test(n));
  const accountForm = (pool) => {
    if (!af || af.pool !== pool.name) return null;
    const ready = af.label.trim() && (af.id ? Object.values(af.values).some(Boolean) || af.label.trim() !== af.was : pool.names.every((n) => af.values[n]));
    return h('div', { class: 'stack tight mt-sm ai-account-form' },
      h('div', { class: 'row wrap' },
        h('div', { class: 'stack tight' },
          h('label', { class: 'micro', for: 'ai-account-label', text: 'Account' }),
          h('input', { class: 'field', id: 'ai-account-label', maxlength: '60', placeholder: 'Buyer 1', autocomplete: 'off', value: af.label,
            oninput: (e) => { state.ai.accountForm = { ...state.ai.accountForm, label: e.target.value }; } })),
        ...pool.names.map((n) => h('div', { class: 'stack tight' },
          h('label', { class: 'micro mono', for: `ai-account-${n}`, text: `{{${n}}}` }),
          h('input', { class: 'field', id: `ai-account-${n}`, type: 'password', maxlength: '500', autocomplete: 'new-password',
            placeholder: af.id ? 'unchanged' : '', value: af.values[n] || '',
            oninput: (e) => { state.ai.accountForm = { ...state.ai.accountForm, values: { ...state.ai.accountForm.values, [n]: e.target.value } }; } })))),
      h('div', { class: 'row tight' },
        btn(af.busy ? 'Saving…' : af.id ? 'Save' : 'Add account', 'primary tiny', () => void saveTestAccount(pool), { disabled: af.busy || !ready }),
        btn('Cancel', 'tiny ghost', () => { state.ai.accountForm = null; render(); })));
  };
  return card('Test accounts', { aside: p.loaded ? h('span', { class: 'caption', text: String(p.items.length) }) : null },
    h('p', { class: 'caption', text: 'Runs at the same time must not sign in as the same person. A pool supplies some names, '
      + 'such as {{LOGIN_EMAIL}} and {{LOGIN_PASSWORD}}, and has several accounts. A task writes the names as for any secret, '
      + 'and each run leases one account of the pool for as long as it runs. A run that finds every account in use waits, '
      + 'then stops and says so. Values are typed into the device and never shown again.' }),
    !p.loaded ? h('p', { class: 'caption', text: 'Loading…' })
      : !p.items.length ? empty('No test accounts yet.', 'Make a pool below, then add its accounts.')
        : h('div', { class: 'stack mt-sm' }, p.items.map((pool) => h('div', { class: 'stack tight ai-pool' },
            h('div', { class: 'row between' },
              h('div', { class: 'stack tight' },
                h('span', { class: 'mono', text: pool.name }),
                h('span', { class: 'caption mono', text: pool.placeholders.join('  ') })),
              h('div', { class: 'row tight' },
                btn('Add account', 'tiny', () => { state.ai.accountForm = { pool: pool.name, id: null, label: '', was: '', values: {}, busy: false }; render(); }),
                btn('Remove pool', 'tiny ghost', () => askRemovePool(pool), { disabled: pool.accounts.some((a) => a.heldBy) }))),
            pool.accounts.length
              ? h('div', { class: 'ai-rows' }, pool.accounts.map((a) => {
                  const w = accountStateWords(a);
                  return h('div', { class: 'row between ai-secret-row' },
                    h('div', { class: 'stack tight' },
                      h('span', { text: a.label }),
                      h('span', { class: 'caption', text: `Saved ${when(a.updatedAt)}` })),
                    h('div', { class: 'row tight' },
                      pill(w.text, w.tone, { dot: false }),
                      btn('Set values', 'tiny', () => { state.ai.accountForm = { pool: pool.name, id: a.id, label: a.label, was: a.label, values: {}, busy: false }; render(); }),
                      btn('Remove', 'tiny ghost', () => askRemoveTestAccount(pool, a), { disabled: Boolean(a.heldBy) })));
                }))
              : h('p', { class: 'caption', text: 'No accounts yet: a task that names this pool is refused until one has every value.' }),
            accountForm(pool)))),
    h('div', { class: 'stack tight mt-md' },
      h('span', { class: 'micro', text: 'Make a pool' }),
      h('div', { class: 'row wrap' },
        h('div', { class: 'stack tight' },
          h('label', { class: 'micro', for: 'ai-pool-name', text: 'Pool' }),
          h('input', { class: 'field mono', id: 'ai-pool-name', maxlength: '40', placeholder: 'BUYER', autocomplete: 'off', spellcheck: 'false', value: pf.name,
            oninput: (e) => {
              const v = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
              state.ai.poolForm = { ...state.ai.poolForm, name: v };
              if (e.target.value !== v) e.target.value = v;
            } })),
        h('div', { class: 'stack tight' },
          h('label', { class: 'micro', for: 'ai-pool-names', text: 'Names it supplies' }),
          h('input', { class: 'field mono', id: 'ai-pool-names', maxlength: '500', placeholder: 'LOGIN_EMAIL, LOGIN_PASSWORD', autocomplete: 'off', spellcheck: 'false', value: pf.names,
            oninput: (e) => { state.ai.poolForm = { ...state.ai.poolForm, names: e.target.value }; } }))),
      h('p', {}, btn(pf.busy ? 'Saving…' : 'Make pool', 'tiny', () => void saveAccountPool(pf.name, poolNames), { disabled: pf.busy || !poolOk }))));
}


/* ---------------------------------------------------------------------------- missions (MFarm Arc) */

/**
 * MISSIONS (ADR-0056, ADR-0058, MFarm Arc P1-2). A build smoke test runs every saved test set to run
 * on each new build, against one build, through eight stages. The page shows each stage as the farm
 * recorded it — its state, who decided it and why — and nothing it did not record: no percentage, no
 * guessed time left (the console's first rule). Live over SSE while it runs; the poll is the fallback.
 */
const MISSION_STAGES = [
  ['intake', 'Intake'], ['understand', 'Understand'], ['plan', 'Plan'], ['prepare', 'Prepare'],
  ['author', 'Author'], ['execute', 'Execute'], ['verify', 'Verify'], ['report', 'Report and learn'],
];
const MISSION_TONE = { passed: 'ok', failed: 'bad', error: 'warn', cancelled: '', running: '' };
const STAGE_TONE = { done: 'ok', failed: 'bad', running: '', waiting: '', skipped: '', pending: '', cancelled: '' };
const MISSION_WORDS = { passed: 'Passed', failed: 'Failed', error: 'No verdict', cancelled: 'Cancelled', running: 'Running' };
/** An exploration has no verdict (ADR-0064), so neither has its mission: `passed` says they all ran (E5.1). */
const EXPLORE_MISSION_WORDS = { passed: 'Explored', error: 'Did not finish' };
const missionWords = (m) => (m.kind === 'explore' && EXPLORE_MISSION_WORDS[m.state]) || MISSION_WORDS[m.state] || m.state;
const missionTone = (m) => (m.kind === 'explore' && m.state === 'passed' ? 'accent' : MISSION_TONE[m.state] ?? '');

/** The open mission's live stream. One at a time; closed when the page shows another, or none. */
let missionStream = null;

function closeMissionStream() {
  if (missionStream) { try { missionStream.es.close(); } catch { /* already closed */ } }
  missionStream = null;
}

function watchMission(id) {
  if (missionStream?.id === id || typeof EventSource === 'undefined') return;
  closeMissionStream();
  const es = new EventSource(`/v1/missions/${encodeURIComponent(id)}/events`);
  missionStream = { id, es };
  // Any event means the rows moved: read them again rather than patch them, so the page shows what
  // the farm has, never what a stream implied.
  const moved = (e) => {
    if (missionStream?.id !== id) return;
    if (e.type === 'mission_finished' || e.type === 'mission_cancelled') closeMissionStream();
    void loadMission(id);
  };
  for (const kind of ['stage_started', 'stage_waiting', 'stage_done', 'stage_skipped', 'stage_retry', 'stage_failed',
    'mission_finished', 'mission_cancelled']) es.addEventListener(kind, moved);
  es.onerror = () => { /* EventSource reconnects by itself; the poll covers the gap */ };
}

export async function loadMissions() {
  const m = state.ai.missions;
  if (m.loading) return;
  state.ai.missions = { ...m, loading: true };
  try {
    const [out, t] = await Promise.all([
      api('/v1/missions?limit=50'),
      // Shadow mode's targets (Arc P2-1): a report that fails to load leaves the list alone.
      api('/v1/missions/targets').catch(() => ({ targets: null })),
    ]);
    state.ai.missions = { ...state.ai.missions, items: out.missions || [], targets: t.targets, loaded: true, loading: false };
  } catch {
    state.ai.missions = { ...state.ai.missions, loaded: true, loading: false };
  }
  scheduleRender();
}

export async function loadMissionTargets() {
  try {
    const t = await api('/v1/missions/targets');
    state.ai.missions = { ...state.ai.missions, targets: t.targets };
  } catch { /* the last report stays */ }
  scheduleRender();
}

export async function loadMission(id) {
  try {
    const out = await api(`/v1/missions/${encodeURIComponent(id)}`);
    state.ai.mission = { id, mission: out.mission, loaded: true, missing: false };
    if (out.mission.state === 'running') watchMission(id);
  } catch (e) {
    state.ai.mission = { id, mission: null, loaded: true, missing: e.status === 404 };
  }
  scheduleRender();
}

export async function startMissionFromConsole() {
  const f = state.ai.missionForm;
  if (!f.build) return;
  state.ai.missionForm = { ...f, busy: true };
  render();
  try {
    const out = await api('/v1/missions', {
      method: 'POST', body: { kind: f.kind || 'build_smoke', build: f.build, ...(f.staging ? { environment: 'staging' } : {}) },
    });
    state.ai.missionForm = { build: '', staging: false, busy: false, kind: f.kind || 'build_smoke' };
    await loadMissions();
    go(`#/ai/missions?m=${out.mission.id}`);
  } catch (e) {
    state.ai.missionForm = { ...state.ai.missionForm, busy: false };
    toast('Could not start the mission', e.message, 'bad');
  }
}

function cancelMissionFromConsole(m) {
  confirmDialog({
    title: 'Cancel this mission?',
    lead: 'Its unfinished stages stop, and its AI runs are asked to stop: a queued run ends now, a running one at its next step.',
    confirm: 'Cancel mission', cancel: 'Keep it running',
    onConfirm: async () => {
      await api(`/v1/missions/${encodeURIComponent(m.id)}/cancel`, { method: 'POST' });
      closeOverlays();
      await Promise.all([loadMission(m.id), loadMissions()]);
    },
  });
}

/** One build, as the picker names it. Android only: Arc tests Android (ADR-0055). */
const missionBuilds = () => state.apps.filter((a) => (a.platform || 'android') === 'android');

/** What each kind a person can start runs (P1-2, P1-8), said once. */
export const MISSION_KIND_WORDS = {
  build_smoke: ['Smoke test', 'Runs every saved test set to "run on every new build" of the app, against the build you pick.'],
  regression: ['Regression', 'Runs every saved test of the app, against the build you pick.'],
};

function missionStartCard() {
  const f = state.ai.missionForm;
  const kind = f.kind || 'build_smoke';
  const builds = missionBuilds();
  if (!builds.length) {
    return card('Test a build', {},
      h('p', { class: 'caption', text: 'Upload a build to the app library first. A mission runs the saved tests of its app against it.' }));
  }
  return card('Test a build', {},
    h('p', { class: 'caption', text: `${MISSION_KIND_WORDS[kind][1]} `
      + 'No model decides anything outside those runs, and their actions go through the action policy.' }),
    h('div', { class: 'row wrap mt-sm' },
      h('select', {
        class: 'field', id: 'mission-kind', 'aria-label': 'What to run',
        onchange: (e) => { state.ai.missionForm = { ...state.ai.missionForm, kind: e.target.value }; render(); },
      }, Object.entries(MISSION_KIND_WORDS).map(([k, [words]]) => h('option', { value: k, text: words, selected: k === kind }))),
      h('select', {
        class: 'field', id: 'mission-build', 'aria-label': 'Build',
        onchange: (e) => { state.ai.missionForm = { ...state.ai.missionForm, build: e.target.value }; render(); },
      },
        h('option', { value: '', text: 'Choose a build…', selected: !f.build }),
        ...builds.map((b) => h('option', { value: b.id, text: aiBuildLabel(b), selected: f.build === b.id }))),
      h('label', { class: 'row tight caption' },
        h('input', {
          type: 'checkbox', id: 'mission-staging', checked: f.staging,
          onchange: (e) => { state.ai.missionForm = { ...state.ai.missionForm, staging: e.target.checked }; render(); },
        }),
        'This is a staging build'),
      btn(f.busy ? 'Starting…' : 'Start', 'primary', () => void startMissionFromConsole(), { disabled: !f.build || f.busy })),
    f.staging ? h('p', { class: 'caption mt-xs', text: 'On a staging build a destructive or financial action waits for a person in Approvals. '
      + 'Anywhere else it is refused.' }) : null,
    kind === 'regression' ? regressionNightly(builds.find((b) => b.id === f.build)) : null);
}

/**
 * EVERY NIGHT, A REGRESSION (P1-8, migration 089): an app's schedule runs every saved test of it on its
 * newest build once a day at an hour (UTC), and its summary goes to the org's Slack reports channel.
 */
export async function loadRegressionSchedules() {
  try {
    const out = await api('/v1/ai/regression-schedules');
    state.ai.regressionSchedules = { items: Array.isArray(out.schedules) ? out.schedules : [], loaded: true };
  } catch {
    state.ai.regressionSchedules = { items: [], loaded: true, failed: true };
  }
  scheduleRender();
}

export async function saveRegressionSchedule(appPackage, body) {
  try {
    await api('/v1/ai/regression-schedules', { method: 'PUT', body: { appPackage, ...body } });
    toast('Saved', body.enabled === false ? 'The nightly regression is paused.' : `Every saved test of ${appPackage} runs on its newest build every night.`, 'ok');
  } catch (e) {
    toast('Could not save the nightly regression', e.message, 'bad');
  }
  await loadRegressionSchedules();
}

export async function deleteRegressionSchedule(id) {
  try {
    await api(`/v1/ai/regression-schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (e) {
    toast('Could not stop it', e.message, 'bad');
  }
  await loadRegressionSchedules();
}

function regressionNightly(app) {
  if (!app) return h('p', { class: 'caption mt-sm', text: 'Choose a build to run its app\'s regression every night.' });
  const sc = state.ai.regressionSchedules;
  if (!sc) { void loadRegressionSchedules(); return h('p', { class: 'caption mt-sm', text: 'Loading…' }); }
  const mine = (sc.items || []).find((x) => x.appPackage === app.packageName) || null;
  const hour = state.ai.regressionHour ?? mine?.hourUtc ?? 1;
  return h('div', { class: 'stack tight mt-sm' },
    h('strong', { text: 'Every night' }),
    h('p', { class: 'caption', text: `Run every saved test of ${app.packageName} on its newest build once a night, with nobody pressing Start. `
      + 'The summary goes to the Slack channel set for reports, if one is.' }),
    mine ? h('div', { class: 'row tight' }, pill(mine.enabled ? 'on' : 'paused', mine.enabled ? 'ok' : 'warn'),
      h('span', { text: hourWords(mine.hourUtc) }),
      mine.lastMissionId ? h('a', { href: `#/ai/missions?m=${mine.lastMissionId}`, text: `last: ${mine.lastStartedOn || 'open it'}` }) : null,
      btn(mine.enabled ? 'Pause' : 'Resume', 'ghost tiny', () => void saveRegressionSchedule(app.packageName, {
        hourUtc: mine.hourUtc, enabled: !mine.enabled, onlyNewBuilds: mine.onlyNewBuilds })),
      btn('Stop', 'ghost tiny', () => void deleteRegressionSchedule(mine.id))) : null,
    mine?.lastNote ? h('p', { class: 'caption', text: `Last night: ${mine.lastNote}` }) : null,
    h('div', { class: 'row tight' },
      h('select', { class: 'field', 'aria-label': 'Hour (UTC)', onchange: (e) => { state.ai.regressionHour = Number(e.target.value); render(); } },
        Array.from({ length: 24 }, (_, i) => h('option', { value: String(i), selected: i === hour, text: hourWords(i) }))),
      btn(mine ? 'Save the hour' : 'Run every night', mine ? 'ghost' : 'primary',
        () => void saveRegressionSchedule(app.packageName, { hourUtc: hour, enabled: true }))));
}

function missionRow(m) {
  return h('a', { class: 'mission-row', href: `#/ai/missions?m=${m.id}`, role: 'listitem' },
    pill(missionWords(m), missionTone(m)),
    h('span', { class: 'mono', text: m.appPackage }),
    m.kind === 'explore' ? pill(m.trigger === 'schedule' ? 'nightly exploration' : 'exploration', '', { dot: false }) : null,
    m.kind === 'regression' ? pill(m.trigger === 'schedule' ? 'nightly regression' : 'regression', '', { dot: false }) : null,
    h('span', { class: 'caption', text: m.summary?.headline || (m.state === 'running' ? 'in progress' : '') }),
    h('span', { class: 'caption', text: ago(m.createdAt) }));
}

function aiMissionsSection() {
  const open = state.route.intent?.m;
  if (open) return aiMissionDetail(String(open));
  closeMissionStream();
  const ms = state.ai.missions;
  return h('div', { class: 'stack' },
    missionStartCard(),
    card('Missions', {},
      !ms.loaded ? h('p', { class: 'caption', text: 'Loading…' })
        : !ms.items.length ? h('p', { class: 'caption', text: 'No missions yet. Start one above.' })
          : h('div', { class: 'stack tight', role: 'list' }, ms.items.map(missionRow))),
    ms.targets ? targetsCard(ms.targets) : null);
}

/**
 * SHADOW MODE'S TARGETS (Arc P2-1, #310; `missions/targets.ts`): each week, against the plan's §8.
 * The numbers and the statuses are the server's; this only says them.
 */
export const TARGET_STATUS_WORDS = {
  met: 'met', missed: 'missed', no_data: 'nothing to measure', no_budget: 'no budget agreed',
  in_progress: 'month not over', not_measured: 'not measured here',
};
const TARGET_TONE = { met: 'ok', missed: 'bad', no_budget: 'warn', in_progress: 'warn' };
const pct = (n) => `${Math.round(n * 100)}%`;
const weekLabel = (w) => (w.partial ? 'This week'
  : new Date(`${w.week}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }));

function targetCell(status, text) {
  return h('td', { class: 'caption' }, status === 'no_data' ? h('span', { text: '—', title: TARGET_STATUS_WORDS.no_data })
    : pill(text ? `${text} · ${TARGET_STATUS_WORDS[status]}` : TARGET_STATUS_WORDS[status], TARGET_TONE[status] || ''));
}

function targetsCard(t) {
  const T = t.targets;
  const rows = [
    [`Drafted bugs approved (at least ${pct(T.bugPrecision)})`, (w) => targetCell(w.bugs.status,
      w.bugs.precision === null ? '' : `${pct(w.bugs.precision)}, ${w.bugs.approved} of ${w.bugs.approved + w.bugs.rejected}`)],
    [`Saved tests passing ${T.replayRuns} of ${T.replayRuns} with no model (at least ${pct(T.replayStability)})`, (w) => targetCell(w.replays.status,
      w.replays.ratio === null ? '' : `${w.replays.stable} of ${w.replays.tests - w.replays.tooFewRuns}`)],
    [`A ticket mission finishes in under ${T.ticketMinutes} minutes`, (w) => {
      const k = w.missions.find((m) => m.kind === 'ticket');
      return targetCell(w.ticketTime.status, k ? `p50 ${k.p50Minutes}, p90 ${k.p90Minutes} min` : '');
    }],
    [T.missionBudgetInr === null ? 'Model cost per mission' : `Model cost per mission (at most ${aiMoney(T.missionBudgetInr)})`,
      (w) => targetCell(w.cost.status, w.cost.modelInrPerMission === null ? ''
        : `${aiMoney(w.cost.modelInrPerMission)}, ${w.cost.deviceMinutesPerMission} device min`)],
  ];
  const v = t.realValue;
  return card('Shadow mode targets', {},
    h('p', { class: 'caption', text: `Missions test and report, and gate nothing. Autonomy waits for ${T.weeksBeforeAutonomy} complete weeks `
      + `of results in a row; this organisation has ${t.weeksOfResults}.` }),
    h('div', { class: 'tablewrap' }, h('table', { class: 'table targets' },
      h('thead', null, h('tr', null, h('th', { text: 'Target' }), t.weeks.map((w) => h('th', { text: weekLabel(w) })))),
      h('tbody', null, rows.map(([words, cell]) => h('tr', null, h('td', { text: words }), t.weeks.map(cell)))))),
    h('p', { class: 'row tight mt-sm' },
      h('span', { class: 'caption', text: v.since
        ? `Bugs people missed, in the first ${T.realValueDays} days of drafts: ${v.foundByMfarm} of at least ${T.realValueBugs}`
          + ` (${v.approved} approved, ${v.alreadyKnown} ${v.alreadyKnown === 1 ? 'was' : 'were'} already known)`
        : `Bugs people missed, in the first ${T.realValueDays} days of drafts: none drafted yet` }),
      pill(TARGET_STATUS_WORDS[v.status], TARGET_TONE[v.status] || '')),
    h('p', { class: 'caption', text: t.unattended.words }),
    T.missionBudgetInr === null ? h('p', { class: 'micro', text: 'No budget per mission is agreed yet: an operator sets MFARM_MISSION_BUDGET_INR.' }) : null);
}

function stageItem(s, words, waitingOn) {
  const tone = STAGE_TONE[s.state] ?? '';
  const facts = [
    s.decidedBy ? `decided by ${s.decidedBy === 'rule' ? 'a rule' : s.decidedBy === 'model' ? 'a model' : 'a person'}` : null,
    s.attempts > 1 ? `attempt ${s.attempts}` : null,
    s.failureCategory ? s.failureCategory.replace(/_/g, ' ') : null,
    s.state === 'pending' && s.failureCategory && s.nextAttemptAt ? `tries again ${when(s.nextAttemptAt)}` : null,
  ].filter(Boolean);
  return h('li', { class: `mission-stage ${s.state}` },
    h('div', { class: 'row tight' }, pill(s.state, tone, { live: s.state === 'running' || s.state === 'waiting' }), h('strong', { text: words })),
    s.reason ? h('p', { class: 'caption', text: s.reason }) : null,
    facts.length ? h('p', { class: 'micro', text: facts.join(' · ') }) : null,
    waitingOn);
}

function aiMissionDetail(id) {
  const d = state.ai.mission;
  if (!d || d.id !== id) { void loadMission(id); return h('p', { class: 'caption', text: 'Loading…' }); }
  if (!d.mission) {
    return h('div', { class: 'stack' }, h('p', { text: d.missing ? 'No such mission in this organisation.' : 'Could not load the mission.' }),
      btn('← All missions', 'ghost tiny', () => go('#/ai/missions')));
  }
  const m = d.mission;
  if (m.state !== 'running') closeMissionStream();
  const runs = (m.stages.find((s) => s.stage === 'execute')?.output?.runs) || [];
  const waiting = state.ai.approvals.items.filter((a) => a.state === 'pending' && runs.some((r) => r.aiRunId === a.runId));
  const picks = m.stages.find((s) => s.stage === 'plan')?.output?.picks || [];
  return h('div', { class: 'stack' },
    h('div', { class: 'row tight' },
      btn('← All missions', 'ghost tiny', () => go('#/ai/missions')),
      m.state === 'running' ? btn('Cancel mission', 'ghost tiny', () => cancelMissionFromConsole(m)) : null),
    card(m.kind === 'explore' ? `Exploration of ${m.appPackage}` : m.kind === 'regression' ? `Regression of ${m.appPackage}` : `Smoke test of ${m.appPackage}`, {},
      h('div', { class: 'row tight' }, pill(missionWords(m), missionTone(m), { live: m.state === 'running' }),
        m.environment === 'staging' ? pill('staging build', '') : null),
      m.summary?.headline ? h('p', { class: 'mt-xs', text: m.summary.headline }) : null,
      h('p', { class: 'micro', text: `Started ${when(m.createdAt)}${m.createdBy ? ` by ${m.createdBy}` : ''}${m.finishedAt ? ` · ended ${when(m.finishedAt)}` : ''}` }),
      // At the provider's price, and said to be: the AI line's runs show a marked-up one (ADR-0061 §6).
      m.modelCost ? h('p', { class: 'micro', text: m.modelCost.calls
        ? `${m.modelCost.calls} model call${m.modelCost.calls === 1 ? '' : 's'} · ${m.modelCost.estimated ? 'about ' : ''}${aiMoney(m.modelCost.inr)} at the provider's price, before device time`
        : 'No model calls yet.' }) : null),
    card('Stages', {},
      h('ol', { class: 'mission-rail', 'aria-label': 'Stages' },
        MISSION_STAGES.map(([key, words]) => {
          const s = m.stages.find((x) => x.stage === key);
          if (!s) return null;
          const extra = key === 'plan' && picks.length
            ? h('ul', { class: 'micro' }, picks.map((p) => h('li', { text: p.reason ? `${p.name} — ${p.reason}` : p.name })))
            : key === 'execute' && runs.length
              ? h('ul', { class: 'micro' }, runs.map((r) => h('li', {}, h('a', { href: `#/ai/${r.aiRunId}`, text: r.name || r.persona || 'the run' }),
                r.status ? ` — ${r.status}` : '', Number.isInteger(r.findings) ? ` · ${r.findings} finding${r.findings === 1 ? '' : 's'}` : '')))
              : null;
          return stageItem(s, words, extra);
        }))),
    waiting.length ? card('Waiting for a person', {}, h('div', { class: 'stack tight' }, waiting.map(approvalCard))) : null);
}

/* ---------------------------------------------------------------------------- approvals (ADR-0060) */

export async function loadApprovals() {
  const a = state.ai.approvals;
  if (a.loading) return;
  // A draft's detail is read again with the queue: a repeat may have brought a newer recording.
  bugDetails.clear();
  state.ai.approvals = { ...a, loading: true };
  try {
    const [pending, recent, drafts] = await Promise.all([
      api('/v1/approvals?state=pending&limit=100'), api('/v1/approvals?state=all&limit=20'),
      // A drafted bug's title can be edited, and its count grows: the queue reads them from the draft.
      api('/v1/ai/bug-drafts?limit=200').catch(() => ({ bugDrafts: [] })),
    ]);
    state.ai.approvals = {
      ...state.ai.approvals, items: pending.approvals || [],
      recent: (recent.approvals || []).filter((x) => x.state !== 'pending'), loaded: true, loading: false,
      drafts: Object.fromEntries((drafts.bugDrafts || []).map((d) => [d.id, d])),
    };
  } catch {
    state.ai.approvals = { ...state.ai.approvals, loaded: true, loading: false };
  }
  scheduleRender();
}

export async function decideFromConsole(a, decision, scope) {
  state.ai.approvals = { ...state.ai.approvals, busy: a.id };
  render();
  try {
    const out = await api(`/v1/approvals/${encodeURIComponent(a.id)}/decision`, {
      method: 'POST', body: decision === 'approve' ? { decision, scope } : { decision },
    });
    toast(decision === 'approve' ? 'Approved' : 'Rejected',
      a.kind === 'bug' ? (decision === 'approve' ? (out?.filing === 'queued' ? BUG_FILING_WORDS : BUG_APPROVED_WORDS) : 'It is not a bug. The reason is kept.')
        : decision === 'approve' ? (scope === 'run' ? `${String(a.actionClass).replace(/_/g, ' ')} actions may go ahead for the rest of this run.` : 'This one action may go ahead.')
        : 'The action was not taken. The agent goes another way.', decision === 'approve' ? 'ok' : '');
  } catch (e) {
    toast('That decision did not go through', e.message, 'bad');
  }
  state.ai.approvals = { ...state.ai.approvals, busy: null };
  await loadApprovals();
}

const CLASS_WORDS = {
  permissions: 'Grant a permission', external_comms: 'Send something outside the app',
  destructive: 'Delete or cancel something', financial: 'Spend or move money',
};

/** Pinned by a test: approving a drafted bug files nothing, and the console must not say it did. */
export const BUG_APPROVED_WORDS = 'Nothing is filed: no Linear connection here names a team for bugs. Copy it as Markdown to file it yourself.';
/** Said only when the farm queued it for Linear: it is filed when Linear answers, not before. */
export const BUG_FILING_WORDS = 'It is being filed in Linear. The link appears here once Linear answers.';

const BUG_EVIDENCE_WORDS = {
  crash: 'The app crashed', stuck: 'The screen stopped changing', measured: 'Measured on the screen',
  text_found: 'The words are on the screen', screenshot: 'A screenshot only', test_failed: 'A test failed',
};

function askRejectBug(a) {
  const reason = h('input', { class: 'input', id: 'bug-reason', placeholder: 'e.g. the label is a brand name', maxlength: '2000' });
  formDialog({
    title: 'Not a bug?',
    lead: 'It is not filed, and a repeat of it is not asked about again.',
    fields: [h('label', { class: 'stack tight' },
      h('span', { class: 'micro', text: 'Why' }), reason,
      h('span', { class: 'caption', text: 'The reasons are how the drafting is measured, and what it learns from.' }))],
    submit: 'Reject',
    onSubmit: async () => {
      const why = reason.value.trim();
      if (!why) throw new Error('Say why it is not a bug: the reasons are how the drafting is measured.');
      await api(`/v1/approvals/${encodeURIComponent(a.id)}/decision`, { method: 'POST', body: { decision: 'reject', reason: why } });
      closeOverlays();
      toast('Rejected', 'It is not a bug. The reason is kept.', '');
      await loadApprovals();
    },
  });
}

function askRetitleBug(a, draft) {
  const title = h('input', { class: 'input', id: 'bug-title', value: draft?.title || a.request?.title || '', maxlength: '200' });
  formDialog({
    title: 'Edit the title',
    lead: 'What gets decided, and filed, is this title. The finding keeps the words the exploration used.',
    fields: [h('label', { class: 'stack tight' }, h('span', { class: 'micro', text: 'Title' }), title)],
    submit: 'Save',
    onSubmit: async () => {
      const t = title.value.trim();
      if (!t) throw new Error('A title has words in it.');
      await api(`/v1/ai/bug-drafts/${encodeURIComponent(a.bugDraftId)}`, { method: 'PATCH', body: { title: t } });
      closeOverlays();
      await loadApprovals();
    },
  });
}

export async function copyBugMarkdown(draftId) {
  try {
    const out = await api(`/v1/ai/bug-drafts/${encodeURIComponent(draftId)}`);
    await navigator.clipboard.writeText(out.bugDraft.markdown);
    toast('Copied as Markdown', 'Steps, expected and actual, the build and the device.', 'ok');
  } catch (e) {
    toast('Could not copy it', e.message || 'The clipboard was refused.', 'bad');
  }
}

/** A draft's detail (#304: its recording, log and what was measured), read once per draft. */
const bugDetails = new Map();
export function bugDetailOf(draftId) {
  if (!draftId) return null;
  const known = bugDetails.get(draftId);
  if (known) return known === 'loading' ? null : known;
  bugDetails.set(draftId, 'loading');
  api(`/v1/ai/bug-drafts/${encodeURIComponent(draftId)}`)
    .then((out) => { bugDetails.set(draftId, out.bugDraft); scheduleRender(); })
    .catch(() => bugDetails.delete(draftId));
  return null;
}

function keptLines(k) {
  if (!k) return [];
  const lines = [];
  if (k.fault) lines.push(`System log: ${k.fault.exception}${k.fault.at ? ` at ${k.fault.at}` : ''}`);
  else if (k.crash) lines.push(k.crash === 'anr' ? 'Android: the app was not responding' : k.crash === 'crash' ? 'Android: the app stopped' : 'The app was not running afterwards');
  if (k.frozenMs !== null && k.frozenMs !== undefined) lines.push(`The screen took ${(k.frozenMs / 1000).toFixed(1)} s to respond`);
  if (k.a11y?.unnamed?.length) lines.push(`${k.a11y.unnamed.length} control${k.a11y.unnamed.length === 1 ? '' : 's'} with no name a screen reader can read`);
  if (k.a11y?.small?.length) lines.push(`${k.a11y.small.length} below ${k.a11y.min} ${k.a11y.unit}: ${k.a11y.small.map((s) => s.name || 'a control').join(', ')}`);
  return lines;
}

function bugApprovalCard(a) {
  const r = a.request || {};
  const draft = (state.ai.approvals.drafts || {})[a.bugDraftId] || null;
  const kept = bugDetailOf(a.bugDraftId)?.kept || null;
  const busy = state.ai.approvals.busy === a.id;
  const open = a.state === 'pending' && new Date(a.deadline).getTime() > Date.now();
  const seen = draft?.occurrences || 1;
  return h('div', { class: 'card inset stack tight' },
    h('div', { class: 'row tight' },
      pill('Bug', r.severity === 'critical' || r.severity === 'major' ? 'warn' : ''),
      h('span', { class: 'micro', text: `${r.severity || ''} · ${BUG_EVIDENCE_WORDS[draft?.evidence || r.evidence] || ''}` }),
      seen > 1 ? h('span', { class: 'chip', text: `seen ${seen} times` }) : null),
    h('p', {}, h('strong', { text: draft?.title || r.title || 'A drafted bug' })),
    r.actual ? h('p', { class: 'caption', text: `Expected: ${r.expected || '—'} · Actual: ${r.actual}` }) : null,
    r.evidenceDetail ? h('p', { class: 'caption', text: r.evidenceDetail }) : null,
    ...keptLines(kept).map((line) => h('p', { class: 'caption mono', text: line })),
    kept && (kept.recording || kept.log) ? h('div', { class: 'row tight' },
      kept.recording ? h('a', { class: 'micro', href: kept.recording.url, target: '_blank', rel: 'noopener', text: 'Watch the recording' }) : null,
      kept.log ? h('a', { class: 'micro', href: kept.log.url, target: '_blank', rel: 'noopener', text: 'The system log' }) : null) : null,
    h('p', { class: 'micro', text: open ? `If nobody decides, it is not filed ${when(a.deadline)}. Found again after that, it is asked about again.`
      : 'Not decided in time: it was not filed.' }),
    h('div', { class: 'row tight' },
      r.diagnosisId
        // Drafted from a diagnosis a person read (ADR-0065): the run it failed in, when it was an AI run.
        ? (r.runId ? h('a', { class: 'micro', href: `#/ai/${r.runId}`, text: 'From a diagnosed failure: open the run' })
          : h('span', { class: 'micro', text: `From a diagnosed failure of ${r.test ? `“${r.test}”` : 'a test'}` }))
        : r.runId ? h('a', { class: 'micro', href: `#/ai/${r.runId}`, text: `Found by ${r.persona || 'an exploration'}: open the run` }) : null,
      a.bugDraftId ? btn('Copy as Markdown', 'ghost tiny', () => void copyBugMarkdown(a.bugDraftId)) : null),
    open ? h('div', { class: 'row tight' },
      btn('Approve', 'primary tiny', () => void decideFromConsole(a, 'approve', 'once'), { disabled: busy }),
      btn('Edit title', 'tiny', () => askRetitleBug(a, draft), { disabled: busy }),
      btn('Not a bug…', 'ghost tiny', () => askRejectBug(a), { disabled: busy })) : null);
}

function approvalCard(a) {
  if (a.kind === 'bug') return bugApprovalCard(a);
  const r = a.request || {};
  const busy = state.ai.approvals.busy === a.id;
  // A control is never offered on a false premise: once the deadline has passed, the run has taken
  // the safe default and gone another way, so there is nothing left to approve.
  const open = a.state === 'pending' && new Date(a.deadline).getTime() > Date.now();
  return h('div', { class: 'card inset stack tight' },
    h('div', { class: 'row tight' }, pill(CLASS_WORDS[a.actionClass] || a.actionClass, a.actionClass === 'destructive' || a.actionClass === 'financial' ? 'warn' : ''),
      h('span', { class: 'micro mono', text: a.rule })),
    r.why ? h('p', { text: `The agent: “${r.why}”` }) : null,
    h('p', { class: 'caption mono', text: `${r.tool || 'action'}${r.words ? ` — ${r.words}` : ''}` }),
    h('p', { class: 'micro', text: open ? `If nobody decides, it is not done ${when(a.deadline)}.` : `Not decided in time: it was not done.` }),
    a.runId ? h('a', { class: 'micro', href: `#/ai/${a.runId}`, text: 'Open the run' }) : null,
    open ? h('div', { class: 'row tight' },
      btn('Approve once', 'primary tiny', () => void decideFromConsole(a, 'approve', 'once'), { disabled: busy }),
      btn('Approve for this run', 'tiny', () => void decideFromConsole(a, 'approve', 'run'), { disabled: busy,
        title: `Every ${a.actionClass.replace(/_/g, ' ')} action of this run goes ahead without asking again.` }),
      btn('Reject', 'ghost tiny', () => void decideFromConsole(a, 'reject'), { disabled: busy })) : null);
}

function aiApprovalsSection() {
  const a = state.ai.approvals;
  const recent = (a.recent || []).slice(0, 10);
  return h('div', { class: 'stack' },
    card('Waiting for a person', {},
      h('p', { class: 'caption', text: 'A mission\'s run asks before it grants a permission or sends something outside the app, and on a '
        + 'staging build before it deletes or pays. Nobody answering means no. An exploration\'s findings wait here too, '
        + 'one draft per problem: a person decides whether each is a bug.' }),
      !a.loaded ? h('p', { class: 'caption', text: 'Loading…' })
        : !a.items.length ? h('p', { class: 'caption mt-sm', text: 'Nothing is waiting.' })
          : h('div', { class: 'stack tight mt-sm' }, a.items.map(approvalCard))),
    recent.length ? card('Decided', {},
      h('ul', { class: 'stack tight' }, recent.map((x) => h('li', { class: 'caption' },
        `${x.state} — ${x.kind === 'bug' ? `bug: ${(a.drafts || {})[x.bugDraftId]?.title || x.request?.title || 'a drafted bug'}`
          : CLASS_WORDS[x.actionClass] || x.actionClass}${x.decidedByEmail ? ` by ${x.decidedByEmail}` : ''}`
          + `${x.reason && x.kind === 'bug' ? ` (“${x.reason}”)` : ''}, ${ago(x.decidedAt)}`,
        x.kind === 'bug' && x.state === 'approved' ? filedLink(bugDetailOf(x.bugDraftId)?.filed) : null,
        x.kind === 'bug' && x.state === 'approved' ? knownControl((a.drafts || {})[x.bugDraftId]) : null)))) : null);
}

/**
 * Did people already know this bug (088, Arc P2-1)? Only a person can say, at any time. Shadow mode's
 * "real bugs people missed" counts an approved bug as found by MFARM unless someone says they knew.
 */
export const KNOWN_WORDS = 'people already knew this one';
function knownControl(d) {
  if (!d) return null;
  return d.alreadyKnown === true
    ? h('span', {}, ` · ${KNOWN_WORDS} `, btn('No, it was new', 'ghost tiny', () => void markKnownFromConsole(d.id, false)))
    : h('span', {}, ' ', btn('We already knew this', 'ghost tiny', () => void markKnownFromConsole(d.id, true)));
}

export async function markKnownFromConsole(draftId, known) {
  try {
    await api(`/v1/ai/bug-drafts/${encodeURIComponent(draftId)}`, { method: 'PATCH', body: { alreadyKnown: known } });
    await loadApprovals();
    // The Missions screen's real-value line counts this answer.
    if (state.ai.missions.targets) await loadMissionTargets();
  } catch (e) {
    toast('Could not save that', e.message || 'The farm refused it.', 'bad');
  }
}

/** Where an approved bug went: its Linear issue, still on its way, or stopped (with why). */
function filedLink(f) {
  if (!f) return null;
  if (f.state === 'sent' && f.url) return h('span', {}, ' · ', h('a', { href: f.url, target: '_blank', rel: 'noopener', text: 'Filed in Linear' }));
  if (f.state === 'dead') return h('span', { class: 'bad' }, ` · Not filed: ${f.error || 'Linear refused it'}`);
  return h('span', {}, ' · Being filed in Linear');
}

/**
 * PERSONAS (ADR-0064 §6, AI Explore E2.2): who explores an app. The library's ten, then the org's
 * own; each with what its phone is set to, in the server's words. Made and changed through the API
 * for now (`/v1/ai/personas`); the exploration screen (E2.5) is where they are picked.
 */
async function loadAiPersonas() {
  if (state.ai.personas.loading) return;
  state.ai.personas = { ...state.ai.personas, loading: true };
  try {
    const out = await api('/v1/ai/personas');
    state.ai.personas = { items: out.aiPersonas || [], loaded: true, loading: false };
  } catch {
    state.ai.personas = { items: [], loaded: true, loading: false, failed: true };
  }
  scheduleRender();
}

const AI_COLOUR_WORDS = { deuteranopia: 'red-green colour blind (deuteranopia)', protanopia: 'red-green colour blind (protanopia)', tritanopia: 'blue-yellow colour blind (tritanopia)' };

function aiPersonasSection() {
  const p = state.ai.personas;
  const own = p.items.filter((x) => !x.builtIn);
  const row = (x) => h('li', { class: 'stack tight' },
    h('div', { class: 'row tight' },
      h('strong', { text: x.name }),
      x.builtIn ? h('span', { class: 'chip', text: 'library', title: 'Adapted from mobile-agent-testers (MIT)' }) : null),
    h('p', { class: 'caption', text: x.about }),
    h('p', { class: 'caption', text: `Wants to: ${x.goal}` }),
    h('p', { class: 'caption mono', text: `Phone: ${x.settingsText}${x.colourFilter ? `; sees as ${AI_COLOUR_WORDS[x.colourFilter] || x.colourFilter}` : ''}` }));
  return h('div', { class: 'stack' },
    card('Personas', {},
      h('p', { class: 'caption', text: 'Who explores your app: a person, what they want, and what their phone is set to. '
        + 'Their phone is set up by the device\u2019s worker and proven undone by its reset.' }),
      !p.loaded ? h('p', { class: 'caption', text: 'Loading\u2026' })
        : p.failed ? h('p', { class: 'caption', text: 'The personas could not be loaded.' })
          : h('ul', { class: 'stack mt-sm' }, p.items.filter((x) => x.builtIn).map(row))),
    p.loaded && !p.failed ? card('Your own', {},
      own.length ? h('ul', { class: 'stack' }, own.map(row))
        : h('p', { class: 'caption', text: 'None yet. Make one with POST /v1/ai/personas: { name, about, goal, settings }.' })) : null);
}

/**
 * AI EXPLORE (ADR-0064, E2.5): the surface a QA lead uses. Pick a build, the personas and a brief;
 * one exploration run starts per persona. Then, live: each persona's progress, report and score, and
 * every finding on the build grouped across personas, its evidence graded by code, each opening the
 * step that saw it. The build being looked at rides in the address (`#/ai/explore?build=<id>`).
 */
const AI_BRIEFS = [
  ['explore', 'Explore', 'Use the app as this person would, and report every problem met.'],
  ['feature', 'One feature', 'Try one feature closely, then the ways it might break. Say which below.'],
  ['reproduce', 'Reproduce a report', 'Follow a reported problem and say exactly what happens. Paste the report below.'],
  ['improve', 'Improve', 'Use the main purpose and report what got in the way. Suggestions count.'],
  ['map', 'Map', 'Visit every screen once, reporting problems on the way. Twice the turns.'],
];
const AI_BRIEF_NEEDS_WORDS = new Set(['feature', 'reproduce']);

/** What code found backing a finding (E2.4), in words, strongest first. */
const AI_EVIDENCE = {
  crash: ['crash in the log', 'bad'],
  stuck: ['stuck', 'warn'],
  measured: ['measured', 'ok'],
  text_found: ['text on screen', 'ok'],
  screenshot: ['screenshot only', ''],
  none: ['no evidence', ''],
};

function aiExploreBuild() {
  const b = state.route.name === 'ai' && state.route.lens === 'explore' ? state.route.intent?.build : null;
  return b ? String(b) : (state.ai.explore.form.build || null);
}

async function loadAiFindings(build) {
  const f = state.ai.explore.findings;
  if (f.loading && f.build === build) return;
  state.ai.explore.findings = { ...f, build, loading: true, ...(f.build === build ? {} : { items: [], groups: [], loaded: false }) };
  try {
    const out = await api(`/v1/ai/findings?build=${encodeURIComponent(build)}`);
    if (state.ai.explore.findings.build !== build) return; // another build was chosen meanwhile
    state.ai.explore.findings = { build, items: out.findings || [], groups: out.groups || [], loaded: true, loading: false, failed: false };
  } catch {
    state.ai.explore.findings = { build, items: [], groups: [], loaded: true, loading: false, failed: true };
  }
  scheduleRender();
}

/**
 * THE SETUP (E4.5): what the phone gets before the persona's first step — a saved sign-in replayed with
 * no AI, a deep link to start on, runtime permissions. Null when none is asked for.
 */
export function aiSetupBody(f) {
  const permissions = String(f.permissions || '').split(/[\s,]+/).filter(Boolean)
    .map((p) => (p.includes('.') ? p : `android.permission.${p.toUpperCase()}`));
  const s = {
    ...(f.setupTest ? { test: f.setupTest } : {}),
    ...(String(f.deepLink || '').trim() ? { deepLink: String(f.deepLink).trim() } : {}),
    ...(permissions.length ? { permissions } : {}),
  };
  return Object.keys(s).length ? s : null;
}

/** The setup's fields: only saved tests with a route can sign in, since a setup never calls the AI. */
function aiSetupFields(f, off, set) {
  const ai = state.ai;
  if (!ai.testsLoaded && !ai.testsLoading) void loadAiTests();
  const routed = (ai.tests || []).filter((t) => t.routeVersion && t.replay !== false && (t.platform || 'android') === 'android');
  return h('details', { class: 'mt-sm', open: Boolean(f.setupTest || f.deepLink || f.permissions) },
    h('summary', { class: 'micro', text: 'Start set up (optional)' }),
    h('p', { class: 'caption', text: 'Done to the phone before the first step, with no AI: the persona starts there, with none of it in mind. '
      + 'If any of it does not work, the run stops on that screen.' }),
    h('div', { class: 'stack tight mt-sm' },
      h('span', { class: 'micro', text: 'Signed in by' }),
      h('select', { class: 'field', 'aria-label': 'Sign-in setup', disabled: off, onchange: (e) => set({ setupTest: e.target.value }) },
        h('option', { value: '', selected: !f.setupTest, text: routed.length ? 'Nobody — start signed out' : 'No saved test with a route yet' }),
        routed.map((t) => h('option', { value: t.id, selected: f.setupTest === t.id, text: t.name })))),
    h('div', { class: 'stack tight mt-sm' },
      h('span', { class: 'micro', text: 'Start at (deep link)' }),
      h('input', { class: 'field', 'aria-label': 'Deep link', disabled: off, value: f.deepLink || '', placeholder: 'yourapp://screen',
        oninput: (e) => { state.ai.explore.form = { ...state.ai.explore.form, deepLink: e.target.value }; } })),
    h('div', { class: 'stack tight mt-sm' },
      h('span', { class: 'micro', text: 'Grant permissions' }),
      h('input', { class: 'field', 'aria-label': 'Permissions', disabled: off, value: f.permissions || '', placeholder: 'CAMERA, POST_NOTIFICATIONS',
        oninput: (e) => { state.ai.explore.form = { ...state.ai.explore.form, permissions: e.target.value }; } })));
}

export async function startExploration() {
  const f = state.ai.explore.form;
  if (!f.build || !f.personas.length || f.busy) return;
  if (AI_BRIEF_NEEDS_WORDS.has(f.brief) && !f.focus.trim()) return;
  state.ai.explore.form = { ...f, busy: true };
  render();
  const started = [];
  const refused = [];
  // One by one, not all at once: a refusal (the budget, no device) is the same for the rest, and
  // stops them, rather than queueing half an exploration.
  for (const persona of f.personas) {
    try {
      const out = await api('/v1/ai/runs', {
        method: 'POST',
        body: { mode: 'explore', persona, brief: f.brief, appId: f.build, platform: 'android', ...(f.focus.trim() ? { prompt: f.focus.trim() } : {}),
          ...(aiSetupBody(f) ? { setup: aiSetupBody(f) } : {}) },
      });
      started.push(out.aiRun.id);
    } catch (e) {
      refused.push(e.message);
      break;
    }
  }
  state.ai.explore.form = { ...state.ai.explore.form, busy: false };
  if (started.length) {
    toast(`Exploring with ${started.length} persona${started.length === 1 ? '' : 's'}`,
      refused.length ? `The rest were not started: ${refused[0]}` : 'Each starts as soon as a device is free. Findings appear as they are found.',
      refused.length ? 'warn' : 'ok');
  } else {
    toast('Could not start the exploration', refused[0] || 'Nothing was started.', 'bad');
  }
  state.ai.loaded = false;
  void loadAiRuns();
  go(`#/ai/explore?build=${encodeURIComponent(f.build)}`);
}

function aiExploreStart(off) {
  const f = state.ai.explore.form;
  const set = (patch) => { state.ai.explore.form = { ...state.ai.explore.form, ...patch }; render(); };
  const personas = state.ai.personas;
  const android = state.apps.filter((a) => (a.platform || 'android') === 'android');
  const needsWords = AI_BRIEF_NEEDS_WORDS.has(f.brief);
  const turns = f.brief === 'map' ? 60 : 30;
  const why = off ? 'AI is not switched on for this farm.' : !f.build ? 'Choose a build.'
    : !f.personas.length ? 'Choose at least one persona.' : needsWords && !f.focus.trim() ? 'Say what to look at.' : null;
  return card('Start an exploration', {},
    h('p', { class: 'caption', text: 'Each persona explores the build on its own phone, set up the way they use it, and reports what '
      + 'it finds as it finds it. Nothing passes or fails: you get findings, each person’s report and a score.' }),
    h('div', { class: 'stack tight mt-sm' },
      h('span', { class: 'micro', text: 'Build' }),
      h('select', { class: 'field', 'aria-label': 'Build to explore', disabled: off, onchange: (e) => set({ build: e.target.value }) },
        h('option', { value: '', selected: !f.build, text: android.length ? 'Choose an Android build' : 'Upload an Android build first' }),
        android.map((a) => h('option', { value: a.id, selected: f.build === a.id, text: `${a.label || a.packageName} ${a.versionName || ''}`.trim() })))),
    h('div', { class: 'stack tight mt-sm' },
      h('span', { class: 'micro', text: 'Personas' }),
      !personas.loaded ? h('p', { class: 'caption', text: 'Loading…' })
        : h('div', { class: 'row tight', role: 'group', 'aria-label': 'Personas' }, personas.items.map((p) => {
          const on = f.personas.includes(p.id);
          return h('button', {
            type: 'button', class: `lens${on ? ' on' : ''}`, 'aria-pressed': String(on), disabled: off,
            title: `${p.about} Phone: ${p.settingsText}`,
            onclick: () => set({ personas: on ? f.personas.filter((x) => x !== p.id) : [...f.personas, p.id] }),
          }, p.name);
        }))),
    h('div', { class: 'stack tight mt-sm' },
      h('span', { class: 'micro', text: 'Brief' }),
      h('select', { class: 'field', 'aria-label': 'Brief', disabled: off, onchange: (e) => set({ brief: e.target.value }) },
        AI_BRIEFS.map(([k, label]) => h('option', { value: k, selected: f.brief === k, text: label }))),
      h('p', { class: 'caption', text: AI_BRIEFS.find(([k]) => k === f.brief)?.[2] || '' })),
    h('div', { class: 'stack tight mt-sm' },
      h('span', { class: 'micro', text: needsWords ? 'What to look at (needed)' : 'Anything to focus on (optional)' }),
      h('textarea', {
        class: 'field ai-explore-focus', rows: 3, maxlength: 4000, disabled: off, value: f.focus,
        placeholder: f.brief === 'reproduce' ? 'Paste the report: what someone did, and what went wrong.' : f.brief === 'feature' ? 'Which feature, in a few words.' : '',
        oninput: (e) => { state.ai.explore.form = { ...state.ai.explore.form, focus: e.target.value }; },
      })),
    aiSetupFields(f, off, set),
    h('div', { class: 'row between mt-md' },
      h('p', { class: 'caption', text: why || `${f.personas.length} run${f.personas.length === 1 ? '' : 's'}, up to ${turns} AI turns each, billed at what each turn uses.` }),
      h('button', { type: 'button', class: 'btn primary', disabled: Boolean(why) || f.busy, onclick: () => void startExploration() },
        f.busy ? 'Starting…' : 'Start exploring')));
}

/** Each persona on the build: how far it got, what it found, what it thought. */
function aiExploreMatrix(build) {
  const runs = state.ai.runs.filter((r) => r.mode === 'explore' && r.appRef === build);
  if (!runs.length) return card('Personas', {}, h('p', { class: 'caption', text: 'No exploration of this build yet.' }));
  return card('Personas', {},
    h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, ['Persona', 'Brief', 'Status', 'Progress', 'Findings', 'Report'].map((t) => h('th', { text: t })))),
      h('tbody', {}, runs.map((r) => h('tr', {},
        h('td', {}, h('a', { href: `#/ai/${r.id}` }, h('strong', { text: r.persona?.name || 'Persona' })), r.persona?.settingsText ? h('div', { class: 'caption mono', text: r.persona.settingsText }) : null),
        h('td', { text: AI_BRIEFS.find(([k]) => k === r.brief)?.[1] || r.brief || '' }),
        h('td', {}, aiStatusPill(r)),
        h('td', { text: aiProgress(r) }),
        h('td', { text: String(r.findings ?? 0) }),
        h('td', { class: 'caption', text: r.status === 'explored' ? (r.summary || '') : r.status === 'error' || r.status === 'cancelled' ? aiStopText(r) : '' }))))));
}

/** A reproduce brief's answer (E4.2): words and the pill's tone. A problem that happens is the bad news. */
const AI_REPRODUCED = {
  yes: ['it happens', 'bad'],
  no: ['did not happen', 'ok'],
  unclear: ['unclear', 'warn'],
};

/**
 * DOES IT HAPPEN ON THESE PHONES? (E4.2): every report reproduced on the build, one table each — the
 * personas down the side, each one's answer, decided by code from its tries, and the step whose screen
 * decided it. `no` only after the report as written and three variations of it.
 */
export function aiReproduceCard(build) {
  const runs = state.ai.runs.filter((r) => r.mode === 'explore' && r.brief === 'reproduce' && r.appRef === build);
  if (!runs.length) return null;
  const reports = new Map();
  for (const r of runs) {
    const key = String(r.prompt || '').trim();
    if (!reports.has(key)) reports.set(key, []);
    reports.get(key).push(r);
  }
  return card('Does it happen?', {},
    h('p', { class: 'caption', text: 'Each report, tried by each persona on its own phone: the report as written, then up to three '
      + 'variations. “Did not happen” means all four were tried.' }),
    [...reports].map(([report, rs]) => {
      const answered = rs.filter((r) => r.reproduced);
      const yes = answered.filter((r) => r.reproduced.answer === 'yes').length;
      return h('div', { class: 'stack tight mt-md' },
        h('p', { class: 'caption' }, h('span', { class: 'micro', text: 'Report ' }), `“${report.slice(0, 240)}${report.length > 240 ? '…' : ''}”`),
        h('p', { class: 'caption', text: answered.length ? `Happens on ${yes} of ${answered.length} phone${answered.length === 1 ? '' : 's'}.` : 'No answer yet.' }),
        h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, ['Persona', 'Answer', 'Seen on'].map((t) => h('th', { text: t })))),
          h('tbody', {}, rs.map((r) => {
            const a = r.reproduced;
            const [words, tone] = a ? AI_REPRODUCED[a.answer] || [a.answer, ''] : [r.status === 'running' || r.status === 'queued' ? 'trying…' : aiStopText(r) || r.status, ''];
            return h('tr', {},
              h('td', {}, h('strong', { text: r.persona?.name || 'Persona' }), r.persona?.settingsText ? h('div', { class: 'caption mono', text: r.persona.settingsText }) : null),
              h('td', {}, a ? pill(words, tone) : h('span', { class: 'caption', text: words })),
              h('td', {}, a?.step ? h('a', { href: `#/ai/${r.id}?step=${a.step}`, text: `step ${a.step}` }) : h('a', { href: `#/ai/${r.id}`, class: 'caption', text: 'the run' })));
          }))));
    }));
}

/**
 * THE BENCHMARK, SCORED (E0.3 → E5.3): on a build of the planted-bug app, how many of its planted
 * bugs the explorations found, by whom, and which they missed — read from the farm, the same answer
 * key the plan's tracker scores by. Any other app has no key, and no card.
 */
const BENCH_APP = 'dev.mfarm.bench';

export async function loadAiBench(build) {
  state.ai.bench = { build, data: null, loading: true };
  try {
    const data = await api(`/v1/ai/bench?build=${encodeURIComponent(build)}`);
    if (state.ai.bench?.build === build) state.ai.bench = { build, data, loading: false };
  } catch (e) {
    if (state.ai.bench?.build === build) state.ai.bench = { build, data: null, loading: false, failed: e.message || true };
  }
  scheduleRender();
}

function aiBenchCard(build) {
  const app = state.apps.find((a) => a.id === build);
  if (app?.packageName !== BENCH_APP) return null;
  const b = state.ai.bench;
  if (b?.build !== build) { void loadAiBench(build); return null; }
  const d = b.data;
  if (!d || typeof d.found !== 'number') {
    return card('Benchmark', {}, h('p', { class: 'caption', text: b.loading ? 'Scoring…' : 'Could not score this build.' }));
  }
  return card('Benchmark', { aside: h('span', { class: 'caption', text: `${Math.round(d.recall * 100)}%` }) },
    h('p', { text: `${d.found} of ${d.planted} planted bugs found.` }),
    h('p', { class: 'caption', text: 'Scored on each finding’s words against the benchmark’s answer key. The screen is not checked, so this can only read higher than a strict score.' }),
    (d.runs || []).length ? h('table', { class: 'table mt-sm' },
      h('thead', {}, h('tr', {}, ['Run', 'Found', 'Findings'].map((t) => h('th', { text: t })))),
      h('tbody', {}, d.runs.map((r) => h('tr', {},
        h('td', {}, h('a', { href: `#/ai/${r.aiRunId}`, text: r.persona || (r.mode === 'crawl' ? 'The crawler' : 'A run') })),
        h('td', { text: `${r.found} of ${d.planted}` }),
        h('td', { text: String(r.findings) }))))) : null,
    d.missed?.length ? h('p', { class: 'caption mt-sm' }, h('span', { class: 'micro', text: 'Missed ' }),
      d.missed.map((m) => `${m.bug} ${m.title}`).join(' · ')) : null,
    d.unmatched?.length ? h('p', { class: 'caption', text: `${d.unmatched.length} finding${d.unmatched.length === 1 ? '' : 's'} matched nothing planted: a real bug nobody planted, or a false finding. They are in Findings below.` }) : null);
}

/**
 * EVERY NIGHT (E5.1): an app's schedule, which explores its newest build once a day at an hour (UTC),
 * as a mission, with the personas and brief it was saved with. Saved from the Start form's choices:
 * the personas picked there, and an explore, improve or map brief (a nightly has nothing to reproduce).
 */
export async function loadExploreSchedules() {
  const sc = state.ai.schedules || { items: [] };
  state.ai.schedules = { ...sc, loading: true };
  try {
    const out = await api('/v1/ai/explore-schedules');
    state.ai.schedules = { items: Array.isArray(out.schedules) ? out.schedules : [], loaded: true, loading: false };
  } catch {
    state.ai.schedules = { items: [], loaded: true, loading: false, failed: true };
  }
  scheduleRender();
}

export async function saveExploreSchedule(appPackage, body) {
  try {
    await api('/v1/ai/explore-schedules', { method: 'PUT', body: { appPackage, ...body } });
    toast('Saved', body.enabled === false ? 'The nightly exploration is paused.' : `It explores the newest build of ${appPackage} every night.`, 'ok');
  } catch (e) {
    toast('Could not save the nightly exploration', e.message, 'bad');
  }
  await loadExploreSchedules();
}

export async function deleteExploreSchedule(id) {
  try {
    await api(`/v1/ai/explore-schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (e) {
    toast('Could not stop it', e.message, 'bad');
  }
  await loadExploreSchedules();
}

const NIGHTLY_BRIEFS = new Set(['explore', 'improve', 'map']);
const hourWords = (h) => `${String(h).padStart(2, '0')}:00 UTC`;

function aiNightlyCard(build, off) {
  const app = state.apps.find((a) => a.id === build);
  if (!app) return null;
  const sc = state.ai.schedules || { items: [], loaded: false };
  const mine = (sc.items || []).find((x) => x.appPackage === app.packageName) || null;
  const f = state.ai.explore.form;
  const hour = state.ai.nightlyHour ?? mine?.hourUtc ?? 2;
  const names = (ids) => ids.map((id) => state.ai.personas.items.find((p) => p.id === id)?.name || id).join(', ');
  const why = off ? 'AI is not switched on for this farm.' : !f.personas.length ? 'Pick the personas in the form above first.'
    : !NIGHTLY_BRIEFS.has(f.brief) ? 'A nightly explores, improves or maps: it has no report to reproduce or feature named.' : null;
  return card('Every night', {},
    h('p', { class: 'caption', text: `Explore the newest build of ${app.packageName} once a night, as a mission, with nobody pressing Run. `
      + 'A night with no new build since the last one is skipped.' }),
    !sc.loaded ? h('p', { class: 'caption', text: 'Loading…' }) : mine ? h('div', { class: 'stack tight mt-sm' },
      h('div', { class: 'row tight' }, pill(mine.enabled ? 'on' : 'paused', mine.enabled ? 'ok' : 'warn'),
        h('span', { text: `${hourWords(mine.hourUtc)} · ${names(mine.personas)} · brief “${mine.brief}”` })),
      mine.lastMissionId ? h('p', { class: 'caption' }, 'Last mission: ', h('a', { href: `#/ai/missions?m=${mine.lastMissionId}`, text: mine.lastStartedOn || 'open it' })) : null,
      mine.lastNote ? h('p', { class: 'caption', text: `Last night: ${mine.lastNote}` }) : null,
      h('div', { class: 'row tight' },
        btn(mine.enabled ? 'Pause' : 'Resume', 'ghost tiny', () => void saveExploreSchedule(app.packageName, {
          personas: mine.personas, brief: mine.brief, hourUtc: mine.hourUtc, enabled: !mine.enabled, onlyNewBuilds: mine.onlyNewBuilds })),
        btn('Stop', 'ghost tiny', () => void deleteExploreSchedule(mine.id)))) : null,
    h('div', { class: 'row tight mt-sm' },
      h('select', { class: 'field', 'aria-label': 'Hour (UTC)', disabled: off, onchange: (e) => { state.ai.nightlyHour = Number(e.target.value); render(); } },
        Array.from({ length: 24 }, (_, i) => h('option', { value: String(i), selected: i === hour, text: hourWords(i) }))),
      btn(mine ? 'Save with the personas above' : 'Explore every night', mine ? 'ghost' : 'primary',
        () => void saveExploreSchedule(app.packageName, { personas: f.personas, brief: f.brief, hourUtc: hour, enabled: true }),
        { disabled: Boolean(why), title: why })),
    why && !off ? h('p', { class: 'caption', text: why }) : null);
}

function aiEvidenceChip(f) {
  const [words, tone] = AI_EVIDENCE[f.evidence] || [f.evidence, ''];
  return pill(words, tone, { dot: f.evidence !== 'none' && f.evidence !== 'screenshot', title: f.evidenceDetail || null });
}

/** Every finding on the build, one group per problem, the best-evidenced first. */
function aiExploreFindings(build) {
  const f = state.ai.explore.findings;
  if (f.build !== build || !f.loaded) return card('Findings', {}, h('p', { class: 'caption', text: 'Loading…' }));
  if (f.failed) return card('Findings', {}, h('p', { class: 'caption', text: 'The findings could not be loaded.' }));
  if (!f.groups.length) return card('Findings', {}, h('p', { class: 'caption', text: 'Nothing found yet.' }));
  const byId = new Map(f.items.map((x) => [x.id, x]));
  const groupOf = new Map(f.groups.flatMap((g) => g.members.map((m) => [m, g])));
  return card(`Findings · ${f.groups.length} problem${f.groups.length === 1 ? '' : 's'}`, {},
    h('p', { class: 'caption', text: 'Grouped across personas: the same screen and a rare word in common. Evidence is what MFARM '
      + 'found backing it without the AI; the severity is the AI’s own.' }),
    h('ul', { class: 'stack mt-sm' }, f.groups.map((g) => {
      const lead = byId.get(g.lead);
      if (!lead) return null;
      const maybe = (g.maybe || []).map((id) => byId.get(id)).filter(Boolean);
      return h('li', { class: 'stack tight ai-finding' },
        h('div', { class: 'row tight' },
          aiEvidenceChip(lead),
          h('span', { class: 'chip', text: lead.severity }),
          h('strong', { text: lead.title }),
          g.members.length > 1 ? h('span', { class: 'caption', text: `found by ${(g.personas || []).join(', ')}` }) : null),
        h('p', { class: 'caption', text: `Expected: ${lead.expected}. Saw: ${lead.actual}` }),
        lead.evidenceDetail ? h('p', { class: 'caption', text: lead.evidenceDetail }) : null,
        aiKeepable(lead) ? h('div', { class: 'row tight' }, btn(keepingFinding === lead.id ? 'Keeping…' : 'Keep as a test', 'tiny ghost',
          () => void keepFindingAsTest(lead), { disabled: Boolean(keepingFinding),
            title: 'A saved test that walks back to this screen on the same phone and checks for it — known bug while it is there, fixed once it is gone. No AI, unless the app changed.' })) : null,
        h('ul', { class: 'row tight' }, g.members.map((id) => byId.get(id)).filter(Boolean).map((m) =>
          h('li', {}, h('a', { href: `#/ai/${m.aiRunId}?step=${m.stepN}`, text: `${m.persona || 'Persona'}, step ${m.stepN}` })))),
        maybe.length ? h('p', { class: 'caption', text: `Maybe the same as: ${maybe.map((x) => `“${x.title}”`).join(', ')}` }) : null);
    })));
}

/**
 * WHICH FINDINGS CAN BE KEPT AS A TEST (E4.1): those that name text on their screen — a quote MFARM
 * found there, or what it measured itself (left in English, cut off). The server decides
 * (`checks.ts` `checkFromFinding`); this only keeps a button from promising what it would refuse.
 */
function aiKeepable(f) {
  return f.evidence === 'text_found' || f.check === 'untranslated' || f.check === 'truncated';
}

let keepingFinding = null;
export async function keepFindingAsTest(f) {
  if (keepingFinding) return;
  keepingFinding = f.id;
  render();
  try {
    const out = await api(`/v1/ai/findings/${encodeURIComponent(f.id)}/test`, { method: 'POST' });
    toast(`Kept as \u201c${out.aiTest.name}\u201d`, 'Each run walks back to that screen on the same phone: known bug while it is there, fixed once it is gone.', 'ok');
    state.ai.testsLoaded = false;
    go('#/ai/tests');
  } catch (e) {
    toast('Could not keep it as a test', e.message, 'bad');
  } finally {
    keepingFinding = null;
    scheduleRender();
  }
}

/**
 * TWO BUILDS, THE SAME PERSONAS (E4.3): each persona's score and findings on the build compared with and
 * on this one, and every problem marked new, gone or on both. Shown once a build to compare with is chosen.
 */
function aiCompareCard(build) {
  const df = state.ai.explore.diff;
  const c = df?.build === build ? df.compare : null;
  // An older server, or one that refused: no comparison, and the map diff still shows.
  if (!c || !c.counts || !Array.isArray(c.personas) || !Array.isArray(c.groups)) return null;
  const nameOf = (id) => {
    const a = state.apps.find((x) => x.id === id);
    return a ? `${a.versionName || a.label || a.packageName}` : 'the other build';
  };
  const byId = new Map((c.findings || []).map((f) => [f.id, f]));
  const side = (r) => (r ? `${r.score ? `${r.score}/10` : r.status} · ${r.findings} finding${r.findings === 1 ? '' : 's'} · ${r.screens} screen${r.screens === 1 ? '' : 's'}` : 'not explored');
  const moved = (p) => (p.scoreChange == null ? '' : p.scoreChange > 0 ? `+${p.scoreChange}` : String(p.scoreChange));
  const mark = { new: ['new', 'bad'], gone: ['gone', 'ok'], both: ['on both', ''] };
  return card(`Compared with ${nameOf(c.base)}`, {
    aside: h('span', { class: 'caption', text: `${c.counts.new} new · ${c.counts.gone} gone · ${c.counts.both} on both` }),
  },
    c.personas.length
      ? h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, ['Persona', nameOf(c.base), nameOf(c.build), 'Score'].map((t) => h('th', { text: t })))),
          h('tbody', {}, c.personas.map((p) => h('tr', {},
            h('td', {}, h('strong', { text: p.persona })),
            h('td', {}, p.base ? h('a', { href: `#/ai/${p.base.id}`, text: side(p.base) }) : h('span', { class: 'caption', text: side(null) })),
            h('td', {}, p.build ? h('a', { href: `#/ai/${p.build.id}`, text: side(p.build) }) : h('span', { class: 'caption', text: side(null) })),
            h('td', { class: 'mono', text: moved(p) })))))
      : h('p', { class: 'caption', text: 'No persona has explored either build yet.' }),
    c.groups.length ? h('ul', { class: 'stack tight mt-sm' }, c.groups.map((g) => {
      const lead = byId.get(g.id);
      if (!lead) return null;
      const [words, tone] = mark[g.change];
      const shot = (ids) => ids.map((id) => byId.get(id)).find((x) => x?.screenshotUrl);
      const was = shot(g.base);
      const now = shot(g.build);
      return h('li', { class: 'row tight' },
        pill(words, tone, { dot: false }),
        h('strong', { text: lead.title }),
        lead.persona ? h('span', { class: 'caption', text: lead.persona }) : null,
        was ? h('a', { href: `#/ai/${was.aiRunId}?step=${was.stepN}`, class: 'caption', text: 'before' }) : null,
        now ? h('a', { href: `#/ai/${now.aiRunId}?step=${now.stepN}`, class: 'caption', text: 'after' }) : null);
    })) : null);
}

function aiExploreSection(off) {
  const build = aiExploreBuild();
  return h('div', { class: 'stack' },
    aiExploreStart(off),
    build ? aiExploreMatrix(build) : null,
    build ? aiBenchCard(build) : null,
    build ? aiNightlyCard(build, off) : null,
    build ? aiReproduceCard(build) : null,
    build ? aiCompareCard(build) : null,
    build ? aiExploreFindings(build) : null,
    build ? aiScreenMapCard(build) : null);
}

/**
 * THE SCREEN MAP (E3.1): every screen the runs on this build reached, as a card with its picture and
 * where it was tapped; each persona's lane through them; and the screens a persona never reached. A
 * person may say two cards are one screen (a list empty and full): Merge, and Split to undo it.
 */
async function loadAiScreenMap(build) {
  const m = state.ai.explore.map;
  if (m.loading && m.build === build) return;
  state.ai.explore.map = { ...m, build, loading: true, ...(m.build === build ? {} : { data: null, loaded: false }) };
  try {
    const data = await api(`/v1/ai/screen-map?build=${encodeURIComponent(build)}`);
    if (state.ai.explore.map.build !== build) return;
    state.ai.explore.map = { build, data, loaded: true, loading: false, failed: false };
  } catch {
    state.ai.explore.map = { build, data: null, loaded: true, loading: false, failed: true };
  }
  scheduleRender();
}

export async function mergeScreens(build, alias, into) {
  try {
    await api('/v1/ai/screen-map/merges', { method: 'POST', body: { build, alias, into } });
    toast('Merged', 'The two cards are one screen now, on this app’s every build.', 'ok');
  } catch (e) {
    toast('Could not merge them', e.message, 'bad');
  }
  state.ai.explore.pick = [];
  await loadAiScreenMap(build);
}

export async function splitScreens(build, id) {
  try {
    await api(`/v1/ai/screen-map/merges/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (e) {
    toast('Could not split them', e.message, 'bad');
  }
  await loadAiScreenMap(build);
}

const aiScreenName = (sig) => `Screen ${String(sig).slice(0, 6)}`;

export async function loadAiMapDiff(build, base) {
  if (!base) { state.ai.explore.diff = { build, base: null, data: null, loading: false, failed: false }; render(); return; }
  state.ai.explore.diff = { build, base, data: null, loading: true, failed: false };
  render();
  try {
    const q = `build=${encodeURIComponent(build)}&base=${encodeURIComponent(base)}`;
    // The two maps, and the two builds' explorations side by side (E4.3): one choice of base, both.
    const [data, compare] = await Promise.all([api(`/v1/ai/screen-map/diff?${q}`), api(`/v1/ai/compare?${q}`).catch(() => null)]);
    if (state.ai.explore.diff.base !== base || state.ai.explore.diff.build !== build) return;
    state.ai.explore.diff = { build, base, data, compare, loading: false, failed: false };
  } catch (e) {
    state.ai.explore.diff = { build, base, data: null, loading: false, failed: e.message || true };
  }
  scheduleRender();
}

/** An exploration aimed at what changed: the Explore form, filled with the diff's own words. */
function aimAtChanges(build, aim) {
  state.ai.explore.form = { ...state.ai.explore.form, build, brief: 'explore', focus: aim };
  toast('Aimed at what changed', 'Pick the personas, then press Start exploring.', '');
  if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
  render();
}

/** E3.2: compare this build's map with another build of the same app. */
function aiMapDiffBlock(build, appPackage) {
  const others = state.apps.filter((a) => a.id !== build && a.packageName === appPackage);
  const df = state.ai.explore.diff.build === build ? state.ai.explore.diff : { base: null, data: null, loading: false, failed: false };
  const d = df.data;
  const list = (label, items) => (items.length ? h('p', { class: 'caption' }, h('span', { class: 'micro', text: `${label} ` }), items.join(', ')) : null);
  const via = (v) => (v?.label ? ` via “${v.label}”` : '');
  return h('div', { class: 'stack tight mt-md' },
    h('span', { class: 'micro', text: 'Compare with another build' }),
    others.length
      ? h('select', { class: 'field', 'aria-label': 'Compare with', onchange: (e) => void loadAiMapDiff(build, e.target.value) },
          h('option', { value: '', selected: !df.base, text: 'Choose a build of this app' }),
          others.map((a) => h('option', { value: a.id, selected: df.base === a.id, text: `${a.label || a.packageName} ${a.versionName || ''}`.trim() })))
      : h('p', { class: 'caption', text: 'No other build of this app to compare with.' }),
    df.loading ? h('p', { class: 'caption', text: 'Comparing…' }) : null,
    df.failed ? h('p', { class: 'caption', text: `Could not compare them${typeof df.failed === 'string' ? `: ${df.failed}` : '.'}` }) : null,
    d ? [
      h('p', { class: 'caption', text: `${d.changed.length} changed, ${d.added.length} new, ${d.notReached.length} not reached, ${d.same.length} the same.` }),
      list('Changed:', d.changed.map((c) => `${aiScreenName(c.screen)} (was ${aiScreenName(c.was)})${via(c.via)}`)),
      list('New:', d.added.map((a) => `${aiScreenName(a.screen)}${via(a.via)}`)),
      list('Not reached:', d.notReached.map(aiScreenName)),
      d.note ? h('p', { class: 'caption', text: d.note }) : null,
      h('div', { class: 'row' },
        btn('Explore what changed', 'primary', () => aimAtChanges(build, d.aim), { disabled: !d.aim, title: d.aim ? null : 'Nothing changed between them.' })),
    ] : null);
}

/**
 * THE CRAWLER (E3.3): a robot maps the build — every control the action policy allows, each field
 * with a made-up value — and calls the model only for a form it cannot get past, when the farm has
 * one. It is the one AI run a farm without a model can start, so the button is never switched off for
 * want of one.
 */
let crawlStarting = false;
export async function startCrawl(build) {
  if (!build || crawlStarting) return;
  crawlStarting = true;
  render();
  try {
    const out = await api('/v1/ai/runs', { method: 'POST', body: { mode: 'crawl', appId: build, platform: 'android' } });
    const calls = out.aiRun.crawl?.stallCalls || 0;
    toast('The crawler is mapping this build', calls
      ? `It starts as soon as a device is free, and may hand up to ${calls} form${calls === 1 ? '' : 's'} it cannot get past to the model.`
      : 'It starts as soon as a device is free. No model is called: forms it cannot get past are listed.', 'ok');
    state.ai.loaded = false;
    void loadAiRuns();
  } catch (e) {
    toast('Could not start the crawler', e.message, 'bad');
  } finally {
    crawlStarting = false;
    scheduleRender();
  }
}

function aiCrawlButton(build) {
  const running = state.ai.runs.some((r) => r.mode === 'crawl' && r.appRef === build && AI_ACTIVE.has(r.status));
  return btn(running ? 'Crawling…' : 'Map with the crawler', 'ghost', () => void startCrawl(build),
    { disabled: running || crawlStarting, title: 'A robot taps every control the action policy allows; the model is asked only where it is stuck.' });
}

function aiScreenMapCard(build) {
  const m = state.ai.explore.map;
  if (m.build !== build || !m.loaded) return card('Screen map', {}, h('p', { class: 'caption', text: 'Loading…' }));
  if (m.failed || !m.data) return card('Screen map', {}, h('p', { class: 'caption', text: 'The screen map could not be loaded.' }));
  const d = m.data;
  if (!d.screens.length) {
    return card('Screen map', { aside: aiCrawlButton(build) },
      h('p', { class: 'caption', text: 'No screens yet: the map is drawn from the runs’ steps. The crawler can draw one with no model.' }));
  }
  const pick = state.ai.explore.pick;
  const toggle = (sig) => {
    state.ai.explore.pick = pick.includes(sig) ? pick.filter((x) => x !== sig) : [...pick, sig].slice(-2);
    render();
  };
  const missedBy = (sig) => Object.entries(d.unreached || {}).filter(([, list]) => list.includes(sig)).map(([who]) => who);
  const mergeOf = (alias) => (d.merges || []).find((x) => x.alias === alias);
  return card(`Screen map · ${d.screens.length} screen${d.screens.length === 1 ? '' : 's'}`, {
    aside: pick.length === 2
      ? btn(`Merge ${aiScreenName(pick[1])} into ${aiScreenName(pick[0])}`, 'primary', () => void mergeScreens(build, pick[1], pick[0]))
      : aiCrawlButton(build),
  },
    h('p', { class: 'caption', text: `From ${d.runs} run${d.runs === 1 ? '' : 's'} on this build. Dots are where a run tapped; `
      + 'pick two cards to say they are one screen.' }),
    h('ul', { class: 'ai-map mt-sm' }, d.screens.map((sc) => {
      const missed = missedBy(sc.screen);
      const picked = pick.includes(sc.screen);
      const dd = state.ai.explore.diff.build === build ? state.ai.explore.diff.data : null;
      const mark = dd ? (dd.changed.some((c) => c.screen === sc.screen) ? 'changed' : dd.added.some((a) => a.screen === sc.screen) ? 'new' : null) : null;
      return h('li', { class: `ai-map-card${picked ? ' on' : ''}` },
        h('div', { class: 'ai-map-shot' },
          sc.first.screenshotUrl ? h('img', { src: sc.first.screenshotUrl, alt: aiScreenName(sc.screen), loading: 'lazy' }) : null,
          sc.size ? sc.taps.map((t) => h('span', {
            class: 'ai-map-tap', title: `${t.label || 'a control'} ×${t.count}`,
            style: { left: `${(((t.x + t.width / 2) / sc.size.width) * 100).toFixed(1)}%`, top: `${(((t.y + t.height / 2) / sc.size.height) * 100).toFixed(1)}%` },
          })) : null),
        h('div', { class: 'row tight' }, h('strong', { text: aiScreenName(sc.screen) }), mark ? pill(mark, 'warn', { dot: false }) : null),
        sc.reachedBy ? h('p', { class: 'caption', text: `via “${sc.reachedBy}”` }) : null,
        h('p', { class: 'caption', text: `${sc.visits} visit${sc.visits === 1 ? '' : 's'} · ${sc.who.join(', ')}` }),
        missed.length ? h('p', { class: 'caption', text: `Not reached by ${missed.join(', ')}` }) : null,
        sc.merged.length ? h('div', { class: 'row tight' }, sc.merged.map((alias) => {
          const mg = mergeOf(alias);
          return mg ? btn(`Split ${aiScreenName(alias)}`, 'ghost', () => void splitScreens(build, mg.id)) : null;
        })) : null,
        h('button', { type: 'button', class: 'link', 'aria-pressed': String(picked), onclick: () => toggle(sc.screen) }, picked ? 'Picked' : 'Pick'));
    })),
    aiMapDiffBlock(build, d.appPackage),
    h('div', { class: 'stack tight mt-md' },
      h('span', { class: 'micro', text: 'Lanes' }),
      h('ul', { class: 'stack tight' }, (d.lanes || []).map((l) => h('li', { class: 'caption mono' },
        `${l.who}: ${l.path.map((x) => String(x).slice(0, 6)).join(' → ')}`)))));
}

async function loadAiSecrets() {
  if (state.ai.secrets.loading) return;
  state.ai.secrets = { ...state.ai.secrets, loading: true };
  try {
    const out = await api('/v1/ai/secrets');
    state.ai.secrets = { items: out.aiSecrets || [], loaded: true, loading: false };
  } catch {
    state.ai.secrets = { items: [], loaded: true, loading: false };
  }
  scheduleRender();
}

export async function saveAiSecret() {
  const f = state.ai.secretForm;
  state.ai.secretForm = { ...f, busy: true };
  render();
  try {
    await api(`/v1/ai/secrets/${encodeURIComponent(f.name)}`, { method: 'PUT', body: { value: f.value } });
    // Gone from the console the moment the farm has it.
    state.ai.secretForm = { name: '', value: '', busy: false };
    toast('Secret saved', `Write {{${f.name}}} in a task. The value is not shown again.`, 'ok');
    await loadAiSecrets();
  } catch (e) {
    state.ai.secretForm = { ...state.ai.secretForm, busy: false };
    toast('Could not save the secret', e.message, 'bad');
  }
  render();
}

async function loadSecureScreens() {
  if (state.ai.secureScreens.loading) return;
  state.ai.secureScreens = { ...state.ai.secureScreens, loading: true };
  try {
    const out = await api('/v1/ai/secure-screens');
    state.ai.secureScreens = { items: out.apps || [], loaded: true, loading: false };
  } catch {
    state.ai.secureScreens = { items: [], loaded: true, loading: false };
  }
  scheduleRender();
}

export async function saveSecureScreens(app, screens) {
  if (!app) return;
  state.ai.releaseForm = { ...state.ai.releaseForm, busy: true };
  render();
  try {
    await api(`/v1/ai/secure-screens/${encodeURIComponent(app)}`, { method: 'PUT', body: { screens } });
    state.ai.releaseForm = { ...state.ai.releaseForm, busy: false };
    toast('Screens saved', screens.length ? `A release check of ${app} opens ${screens.length} screen${screens.length === 1 ? '' : 's'}.` : `${app} has no screens to check now.`, 'ok');
    await loadSecureScreens();
  } catch (e) {
    state.ai.releaseForm = { ...state.ai.releaseForm, busy: false };
    toast('Could not save the screens', e.message, 'bad');
  }
  render();
}

export async function startReleaseCheck(build) {
  state.ai.releaseForm = { ...state.ai.releaseForm, busy: true };
  render();
  try {
    const out = await api('/v1/ai/release-checks', { method: 'POST', body: { appId: build } });
    state.ai.releaseForm = { ...state.ai.releaseForm, busy: false };
    go(`#/ai/${out.aiRun.id}`);
  } catch (e) {
    state.ai.releaseForm = { ...state.ai.releaseForm, busy: false };
    toast('The release check did not start', e.message, 'bad');
    render();
  }
}

async function loadAccountPools() {
  if (state.ai.accountPools.loading) return;
  state.ai.accountPools = { ...state.ai.accountPools, loading: true };
  try {
    const out = await api('/v1/ai/account-pools');
    state.ai.accountPools = { items: out.accountPools || [], loaded: true, loading: false };
  } catch {
    state.ai.accountPools = { items: [], loaded: true, loading: false };
  }
  scheduleRender();
}

export async function saveAccountPool(name, names) {
  state.ai.poolForm = { ...state.ai.poolForm, busy: true };
  render();
  try {
    await api(`/v1/ai/account-pools/${encodeURIComponent(name)}`, { method: 'PUT', body: { names } });
    state.ai.poolForm = { name: '', names: '', busy: false };
    toast('Pool saved', `Add its accounts, then write ${names.map((n) => `{{${n}}}`).join(' ')} in a task.`, 'ok');
    await loadAccountPools();
  } catch (e) {
    state.ai.poolForm = { ...state.ai.poolForm, busy: false };
    toast('Could not save the pool', e.message, 'bad');
  }
  render();
}

export async function saveTestAccount(pool) {
  const f = state.ai.accountForm;
  state.ai.accountForm = { ...f, busy: true };
  render();
  // Only the values typed: an empty field on an existing account keeps the value it has.
  const values = Object.fromEntries(Object.entries(f.values).filter(([, v]) => v));
  try {
    if (f.id) {
      await api(`/v1/ai/account-pools/${encodeURIComponent(pool.name)}/accounts/${f.id}`, { method: 'PATCH',
        body: { ...(f.label.trim() !== f.was ? { label: f.label.trim() } : {}), ...(Object.keys(values).length ? { values } : {}) } });
    } else {
      await api(`/v1/ai/account-pools/${encodeURIComponent(pool.name)}/accounts`, { method: 'POST', body: { label: f.label.trim(), values } });
    }
    // Gone from the console the moment the farm has it.
    state.ai.accountForm = null;
    toast('Account saved', 'Its values are not shown again.', 'ok');
    await loadAccountPools();
  } catch (e) {
    state.ai.accountForm = { ...state.ai.accountForm, busy: false };
    toast('Could not save the account', e.message, 'bad');
  }
  render();
}

function askRemoveTestAccount(pool, a) {
  confirmDialog({
    title: `Remove ${a.label}?`,
    lead: `Runs that name the pool ${pool.name} lease its other accounts.`,
    removes: [`The values saved for ${a.label}`],
    confirm: 'Remove',
    onConfirm: async () => {
      try {
        await api(`/v1/ai/account-pools/${encodeURIComponent(pool.name)}/accounts/${a.id}`, { method: 'DELETE' });
        toast('Account removed', `${a.label} is gone.`, '');
      } catch (e) {
        toast('Could not remove the account', e.message, 'bad');
      }
      await loadAccountPools();
    },
  });
}

function askRemovePool(pool) {
  confirmDialog({
    title: `Remove the pool ${pool.name}?`,
    lead: `A task that names ${pool.placeholders.join(' ')} is refused until they are saved again.`,
    removes: [`${pool.accounts.length} account${pool.accounts.length === 1 ? '' : 's'} and their values`],
    confirm: 'Remove',
    onConfirm: async () => {
      try {
        await api(`/v1/ai/account-pools/${encodeURIComponent(pool.name)}`, { method: 'DELETE' });
        toast('Pool removed', `${pool.name} is gone.`, '');
      } catch (e) {
        toast('Could not remove the pool', e.message, 'bad');
      }
      await loadAccountPools();
    },
  });
}

function askRemoveAiSecret(x) {
  confirmDialog({
    title: `Remove ${x.placeholder}?`,
    lead: 'A task that names it is refused until it is saved again, and a saved test that types it fails that step.',
    removes: [`The value saved as ${x.placeholder}`],
    confirm: 'Remove',
    onConfirm: async () => {
      try {
        await api(`/v1/ai/secrets/${encodeURIComponent(x.name)}`, { method: 'DELETE' });
        toast('Secret removed', `${x.placeholder} is gone.`, '');
      } catch (e) {
        toast('Could not remove the secret', e.message, 'bad');
      }
      await loadAiSecrets();
    },
  });
}

function aiBudgetCard(b) {
  return card('This month', {},
    h('p', { class: 'ai-metric', text: `${aiMoney(b.spentInr)} of ${aiMoney(b.budgetInr)}` }),
    h('div', { class: 'meter', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(b.budgetInr),
      'aria-valuenow': String(b.spentInr), 'aria-label': 'AI budget used' },
      h('i', {
        class: b.spentInr >= b.budgetInr * 0.9 ? 'bad' : b.spentInr >= b.budgetInr * 0.7 ? 'warn' : 'ok',
        style: { width: `${Math.min(100, b.budgetInr ? (b.spentInr / b.budgetInr) * 100 : 100).toFixed(1)}%` },
      })),
    h('p', { class: 'caption mt-sm', text: 'A run stops before the step that would go past the budget, '
      + 'so it can never be exceeded.' }));
}

/**
 * THE LIST (proposals 7–10): one line per run, the moving ones first, and a search and two filters
 * above it that say how many each would show.
 */
function aiRunsSection() {
  const ai = state.ai;
  if (!ai.loaded) return card(null, {}, h('p', { class: 'caption', text: 'Loading…' }));
  if (!ai.runs.length) {
    return card(null, {},
      empty('No AI runs yet.', 'Describe a test in plain English, and a real device does it.'),
      h('p', { class: 'mt-sm' }, btn('Start an AI run', 'primary', () => go('#/ai/new'))));
  }
  const runs = ai.runs;
  const f = aiListFilter();
  // Counted over everything BUT the status, so each chip says how many it would show if pressed.
  const pool = runs.filter((r) => aiMatches(r, f));
  const shown = aiShownRuns(f);
  const tests = [...new Map(runs.filter((r) => r.test).map((r) => [r.test.id, r.test.name])).entries()];
  const builds = [...new Set(runs.map((r) => r.appRef).filter(Boolean))];
  const narrowed = f.status !== 'all' || Boolean(f.q || f.test || f.build);

  return card(null, { class: 'ai-list' },
    h('div', { class: 'row wrap ai-toolbar' },
      h('div', { class: 'row tight wrap', role: 'group', 'aria-label': 'Show runs' },
        AI_FILTERS.map(([k, label]) => h('button', {
          type: 'button', class: `levelchip${f.status === k ? ' on' : ''}`, 'aria-pressed': String(f.status === k),
          onclick: () => setAiList({ status: k }),
        }, `${label} ${pool.filter((r) => aiFilterMatches(k, r)).length}`))),
      h('span', { class: 'spacer' }),
      h('input', {
        class: 'field ai-search', id: 'ai-search', type: 'search', placeholder: 'Search tasks',
        'aria-label': 'Search tasks', autocomplete: 'off', spellcheck: 'false', value: f.q,
        oninput: (e) => setAiList({ q: e.target.value }),
      }),
      tests.length
        ? h('select', {
            class: 'field', id: 'ai-filter-test', 'aria-label': 'Saved test',
            onchange: (e) => setAiList({ test: e.target.value }),
          },
            h('option', { value: '', selected: !f.test, text: 'Any saved test' }),
            tests.map(([id, name]) => h('option', { value: id, selected: f.test === id, text: name })),
            h('option', { value: 'none', selected: f.test === 'none', text: 'Not a saved test' }))
        : null,
      builds.length > 1
        ? h('select', {
            class: 'field', id: 'ai-filter-build', 'aria-label': 'App build',
            onchange: (e) => setAiList({ build: e.target.value }),
          },
            h('option', { value: '', selected: !f.build, text: 'Any build' }),
            builds.map((ref) => h('option', { value: ref, selected: f.build === ref, text: aiRefLabel(ref) })))
        : null,
    ),
    shown.length
      ? h('div', { class: 'ai-rows', role: 'list' }, shown.map(aiRunRow))
      : empty('No runs match.', 'Clear the search, or pick All.'),
    h('div', { class: 'row between mt-sm' },
      h('span', { class: 'caption', text: `${shown.length} of ${runs.length}${runs.length >= AI_LIST_LIMIT ? ' most recent' : ''} `
        + `run${runs.length === 1 ? '' : 's'}` }),
      narrowed ? btn('Clear filters', 'tiny ghost', () => setAiList({ status: 'all', q: '', test: '', build: '' })) : null),
  );
}

/**
 * ONE RUN, ONE LINE (proposals 7 and 8): status · task · build · progress · how long · when — about
 * 40px where a row used to be 90. What it cost and who started it are on the run's own page; on the
 * list they were two more things to read past on every row to find the one wanted.
 *
 * A LINK, not a button: a run opens in a new tab like any other page, and its address is the run.
 */
function aiRunRow(r) {
  const active = AI_ACTIVE.has(r.status);
  const build = aiBuildOf(r.appRef);
  // Why a run has no verdict stays ON the row. It was a tooltip once, and a run that died at once
  // looked like a run that had never happened (2026-09-26).
  const why = r.status === 'error' ? aiStopText(r) : null;
  const from = r.test ? r.test.name : build ? aiBuildLabel(build) : '';
  return h('a', { class: `airow${active ? ' live' : ''}`, href: `#/ai/${r.id}`, role: 'listitem', title: r.prompt },
    h('span', { class: 'airow-status' }, aiStatusPill(r)),
    h('span', { class: 'airow-main' },
      h('span', { class: 'airow-task', text: aiOneLine(r.prompt) }),
      why ? h('span', { class: 'airow-why', text: why }) : null),
    h('span', { class: 'airow-cell airow-from', text: from, title: r.test ? `Saved test · ${r.appRef || 'no build'}` : (build?.packageName || null) }),
    h('span', { class: 'airow-cell', text: aiProgress(r) }),
    h('span', { class: 'airow-cell', text: r.startedAt ? lengthInWords(r.startedAt, r.endedAt) : '' }),
    h('span', { class: 'airow-cell airow-when', text: ago(r.createdAt), title: when(r.createdAt) }),
  );
}

/** NEW RUN: the form, the go / no-go, and — collapsed — what an AI run is and the other way in. */
function aiNewRun(off) {
  const ai = state.ai;
  const p = ai.pricing;
  const d = ai.draft;
  const regions = aiRegionsFor(d.platform);
  const profileSpec = p?.profiles?.[d.profile];
  // A platform this farm has no devices for is shown, and not offered: a run for it would queue
  // until its timeout and end "no device" — a control on a false premise.
  const hasPlatform = (v) => state.devices.some((x) => x.platform === v);

  const form = card('New AI run', {},
    off
      ? h('p', { class: 'caption', text: 'AI runs are not switched on for this farm yet. An operator turns them '
          + 'on by giving the control plane a model credential; until then nothing can be queued here.' })
      : null,
    h('label', { class: 'micro', for: 'ai-prompt', text: 'What should happen' }),
    h('textarea', {
      class: 'field ai-prompt', id: 'ai-prompt', rows: '5', maxlength: '4000', disabled: off,
      // The example writes the password the way it should be written (ADR-0045): it used to model
      // exactly the habit that put a real PIN on a public share page (D52).
      placeholder: 'e.g. Open the app, log in as demo@acme.test with password {{PASSWORD}}, add any shirt '
        + 'to the cart, and check the cart shows 1 item.',
      oninput: (e) => { state.ai.draft = { ...state.ai.draft, prompt: e.target.value }; },
    }, d.prompt),
    aiSecretHint(off),
    h('div', { class: 'row wrap mt-sm' },
      h('div', { class: 'stack tight' },
        h('span', { class: 'micro', text: 'Mode' }),
        h('div', { class: 'row lensrow', role: 'radiogroup', 'aria-label': 'Mode' },
          ['flash', 'pro'].map((k) => h('button', {
            type: 'button', role: 'radio', 'aria-checked': String(d.profile === k),
            class: `lens${d.profile === k ? ' on' : ''}`, disabled: off,
            title: k === 'flash'
              ? 'Acts every turn. Fastest and cheapest.'
              : 'Plans checkpoints first; a verdict the screen cannot confirm is checked again on a fresh screen.',
            onclick: () => { state.ai.draft = { ...state.ai.draft, profile: k }; render(); },
          }, k === 'flash' ? 'Flash' : 'Pro')))),
      h('div', { class: 'stack tight' },
        h('span', { class: 'micro', text: 'Platform' }),
        h('select', {
          class: 'field', disabled: off,
          onchange: (e) => { state.ai.draft = { ...state.ai.draft, platform: e.target.value }; void loadAiReadiness(); },
        }, ['android', 'ios'].map((v) => h('option', {
          value: v, selected: d.platform === v, disabled: !hasPlatform(v) && d.platform !== v,
          // Short, because a select is as wide as its longest option.
          text: `${v === 'ios' ? 'iOS' : 'Android'}${hasPlatform(v) ? '' : ' (no devices)'}`,
        })))),
      h('div', { class: 'stack tight' },
        h('span', { class: 'micro', text: 'App build' }),
        h('select', {
          class: 'field', disabled: off,
          onchange: (e) => { state.ai.draft = { ...state.ai.draft, appId: e.target.value }; },
        },
          h('option', { value: '', selected: !d.appId, text: 'None — use what is on the device' }),
          state.apps.map((a) => h('option', {
            value: a.id, selected: d.appId === a.id,
            text: `${a.label || a.packageName} ${a.versionName || ''}`.trim(),
          })))),
      regions.length > 1
        ? h('div', { class: 'stack tight' },
            h('span', { class: 'micro', text: 'Region' }),
            h('select', {
              class: 'field', disabled: off,
              onchange: (e) => { state.ai.draft = { ...state.ai.draft, region: e.target.value }; },
            }, regions.map((r) => h('option', { value: r, selected: (d.region || regions[0]) === r, text: r }))))
        : null,
    ),
    aiSaveRow(off),
    off ? null : aiReadinessStrip(),
    h('div', { class: 'row between mt-md' },
      h('p', { class: 'caption', text: profileSpec
        ? `About ${aiMoney(profileSpec.estimateInr)} per AI turn, billed at what each turn uses — one turn can take `
          + `several steps. Up to ${profileSpec.stepCap} turns, plus device time.`
        : ' ' }),
      btn(ai.busy ? 'Starting…' : 'Start AI run', 'primary', () => void startAiRun(),
        { disabled: off || ai.busy || !d.prompt.trim() || Boolean(aiBlocked()), title: aiBlocked()?.message || null }),
    ),
  );

  const about = h('details', { class: 'card ai-about' },
    h('summary', { class: 'caption', text: 'What an AI run is for, and driving a device from your own AI agent' }),
    h('p', { class: 'caption mt-sm', text: 'Smoke checks, click-paths your team runs by hand, and exploring a new '
      + 'build. The agent can take a different path each time, so an AI run is not a CI gate — for that, keep a '
      + 'scripted suite on the hub.' }),
    h('p', { class: 'caption mt-sm', text: 'Claude Code, Cursor or any MCP client can borrow a device and drive '
      + 'it itself. Register the MFARM server once:' }),
    copyrow(mcpCommand(), 'Copy'),
    cliNeedsLine());

  return [form, about];
}

function aiTestsSection(off) {
  const ai = state.ai;
  if (!ai.testsLoaded) return card(null, {}, h('p', { class: 'caption', text: 'Loading…' }));
  if (!ai.tests.length) {
    return card(null, {},
      empty('No saved tests yet.', 'Write a task under New run and press “Save as a test”: it then runs in one '
        + 'click, or on every new build of the app.'),
      h('p', { class: 'mt-sm' }, btn('New run', '', () => go('#/ai/new'))));
  }
  return aiTestsCard(off);
}

/* ------------------------------------------------------------------------------ one AI run */

/**
 * BACK, AND THE RUNS EITHER SIDE (proposals 1 and 3). Back goes to the list as it was left — its
 * filters are in the address it was left at, and the scroll position is put back on arrival (see the
 * `hashchange` handler) — so opening a run and returning costs nothing. Newer and Older walk the same
 * filtered list, so nobody has to bounce off it to read the next failure.
 */
function aiRunNav(r) {
  const { newer, older } = r ? aiNeighbours(r.id) : { newer: null, older: null };
  return h('div', { class: 'row between backrow' },
    btn('← All AI runs', 'ghost tiny', () => go(state.ai.listHash || '#/ai'),
      { title: 'Back to the list, as you left it (Esc)' }),
    newer || older
      ? h('span', { class: 'row tight' },
          btn('← Newer', 'ghost tiny', () => go(`#/ai/${newer.id}`),
            { disabled: !newer, title: newer ? `${aiClip(newer.prompt, 80)} (K)` : 'The newest run in the list' }),
          btn('Older →', 'ghost tiny', () => go(`#/ai/${older.id}`),
            { disabled: !older, title: older ? `${aiClip(older.prompt, 80)} (J)` : 'The oldest run in the list' }))
      : null);
}

function aiNeighbours(id) {
  const list = aiFiltered(aiListFilter());
  const i = list.findIndex((x) => x.id === id);
  return i < 0 ? { newer: null, older: null } : { newer: list[i - 1] || null, older: list[i + 1] || null };
}

/** The step on show: the one chosen, else the last that has a screen. */
function aiChosenStep(steps) {
  return steps.find((s) => s.n === state.ai.stepN) || [...steps].reverse().find((s) => s.screenshotUrl) || null;
}

/** Previous / Next screen, from the buttons and from ← / →. Only steps WITH a screen, so neither lands on a blank. */
function aiStepBy(delta) {
  const det = state.ai.detail;
  if (!det || det.aiRun?.id !== state.route.id) return;
  const steps = det.steps || [];
  const shots = steps.filter((s) => s.screenshotUrl);
  const i = shots.indexOf(aiChosenStep(steps));
  const next = shots[i + delta];
  if (i >= 0 && next) {
    state.ai.stepN = next.n;
    render();
  }
}

function screenAiRun() {
  const id = state.route.id;
  const ai = state.ai;
  const det = ai.detail?.aiRun?.id === id ? ai.detail : null;
  if (!det && !ai.detailLoading) void loadAiRun(id);
  if (!ai.pricing && !ai.pricingLoading) void loadAiPricing();
  // For Newer / Older on a run opened straight from a link.
  if (!ai.loaded && !ai.loading) void loadAiRuns();
  if (!det) {
    return [aiRunNav(null), pageHead(null, 'AI run', null), h('p', { class: 'caption', text: 'Loading…' })];
  }
  if (det.missing) {
    return [aiRunNav(null), pageHead(null, 'AI run', null),
      card(null, {}, det.missing === 'not_found'
        ? empty('There is no AI run at this address.',
            'It may belong to another organisation — the API answers those the same way, on purpose — or the link is mistyped.')
        : empty('This AI run could not be loaded.', det.message || 'Try again in a moment.'))];
  }
  const r = det.aiRun;
  const steps = det.steps || [];
  const chosen = aiChosenStep(steps);
  const active = AI_ACTIVE.has(r.status);
  const concluded = r.status === 'passed' || r.status === 'failed';
  const build = aiBuildOf(r.appRef);

  return [
    aiRunNav(r),
    // Proposal 11: the TASK is the title. "AI run" told nobody which run they were looking at, and
    // the one thing that identifies a run was in a card further down.
    h('div', { class: 'ai-head' },
      pageHead(null, aiClip(r.prompt, 180), null, aiRunActions(r, active)),
      aiFactsLine(r, build),
      r.secretsHidden
        ? h('p', { class: 'caption', text: 'Values given as a password, PIN, passcode or code are hidden here and on shared '
            + 'links (••••). The agent still uses them, and Run again copies them back.' })
        : null),
    h('div', { class: 'split' },
      h('div', { class: 'content' }, aiVerdictCard(r, active, concluded), aiChecksCard(r), aiRouteChangeCard(r, det), aiTestAccountsLine(det), aiModelCallsLine(r, det),
        aiTimeline(steps, chosen, active), aiDetailsCard(r, build, det)),
      // Sticky: the steps are a long list and the screen is what choosing one is FOR. It used to
      // scroll away, so picking step 3 at the bottom changed a picture nobody could see.
      h('div', { class: 'rail ai-rail' }, aiScreenCard(r, steps, chosen, active))),
  ];
}

/** One line under the title: what kind of run, on what, how far and how long (proposal 11). */
function aiFactsLine(r, build) {
  const facts = [
    r.profile === 'pro' ? 'Pro' : 'Flash',
    r.platform === 'ios' ? 'iOS' : 'Android',
    build ? aiBuildLabel(build) : r.appRef ? aiRefLabel(r.appRef) : null,
    aiProgress(r),
    r.startedAt ? lengthInWords(r.startedAt, r.endedAt) : null,
    ago(r.createdAt),
  ].filter(Boolean);
  return h('p', { class: 'row tight wrap ai-facts' }, aiStatusPill(r), h('span', { class: 'caption', text: facts.join(' · ') }));
}

/**
 * THE HEADER'S BUTTONS (proposal 15): Run again, and everything else under More. There were up to
 * six buttons of equal weight here, and the one pressed most sat last in the row.
 */
function aiRunActions(r, active) {
  return h('span', { class: 'row tight wrap' },
    active && !r.cancelRequested ? btn('Stop', 'ghost', () => void cancelAiRun(r.id)) : null,
    btn('Run again', 'primary', () => void aiRunAgain(r), { title: 'A new run with this task, mode and app build — you can edit it first' }),
    aiMoreMenu(r));
}

/**
 * MORE: each entry only when it can work — the exports only for a PASSED run, the one route known to
 * work; Share only for a verdict. Built only while open, and closed by a choice, a click elsewhere or
 * Esc (see the document listeners).
 */
function aiMoreMenu(r) {
  const concluded = r.status === 'passed' || r.status === 'failed';
  const open = state.ai.menu === r.id;
  const close = () => { state.ai.menu = null; };
  const item = (label, onclick, title) => h('button', {
    type: 'button', class: 'menu-item', role: 'menuitem', title: title || null,
    onclick: () => { close(); onclick(); render(); },
  }, label);
  // Plain links for the exports, so the browser downloads with the session cookie.
  const link = (label, href, title) => h('a', {
    class: 'menu-item', role: 'menuitem', href, download: '', title,
    onclick: () => { close(); scheduleRender(); },
  }, label);
  const script = (lang) => `/v1/ai/runs/${encodeURIComponent(r.id)}/script?lang=${lang}&origin=${encodeURIComponent(location.origin)}`;
  const items = [
    // C10: the verdict is the session's test result, so it shares through the same links every
    // result does — and the public page shows the task and each step's screen, never typed text.
    concluded && r.sessionId
      ? item('Share', () => void shareAiRun(r), 'A link anyone can open: the task, the verdict and each step’s screen. Typed text is hidden.')
      : null,
    // C9: the route this run took, as code.
    r.status === 'passed' ? link('Export WebdriverIO', script('webdriverio'), 'This run’s steps as a WebdriverIO script for the hub — deterministic, and no AI cost to run') : null,
    r.status === 'passed' ? link('Export pytest', script('python'), 'This run’s steps as a pytest script for the hub') : null,
    // E4.6: the route as a file a team owns, on an app MFARM installed (a trace starts by launching it).
    // Typed values are written by name only. An exploration's route exports too, with no verdict to check.
    (r.status === 'passed' || r.status === 'explored') && r.appRef
      ? link('Export ECR trace', script('ecr'), 'This run’s route as an Explore-Compile-Replay trace (JSON); typed values by name only') : null,
    (r.status === 'passed' || r.status === 'explored') && r.appRef
      ? link('Export Maestro flow', script('maestro'), 'This run’s route as a Maestro flow, compiled the way Explore-Compile-Replay compiles one') : null,
    r.sessionId
      ? item('Open the device session', () => {
          // Remembered so the session page can lead back here — see `aiRunOfSession`.
          state.ai.cameFrom = { sessionId: r.sessionId, runId: r.id, prompt: r.prompt };
          go(`#/sessions/${r.sessionId}`);
        }, 'The session this run used: every WebDriver command, the log and the recording')
      : null,
  ].filter(Boolean);
  if (!items.length) return null;
  return h('span', { class: 'menu-wrap' },
    h('button', {
      type: 'button', class: `btn ghost${open ? ' on' : ''}`, 'aria-haspopup': 'menu', 'aria-expanded': String(open),
      onclick: () => { state.ai.menu = open ? null : r.id; render(); },
    }, 'More'),
    open ? h('div', { class: 'menu', role: 'menu' }, items) : null);
}

function aiVerdictCard(r, active, concluded) {
  if ((r.mode === 'explore' || r.mode === 'crawl') && !active) return aiReportCard(r);
  const detail = !active && !concluded ? aiStopDetail(r) : null;
  return card('Verdict', { aside: aiStatusPill(r) },
    concluded
      ? [h('p', { text: r.summary || '' }),
         r.evidence ? h('p', { class: 'caption mt-sm' }, h('span', { class: 'micro', text: 'Evidence ' }), r.evidence) : null]
      : active
        ? h('p', { class: 'caption', text: r.status === 'queued'
            ? (aiReady() && !aiReady().checks.model.ok
                ? `Waiting for the AI model provider: ${aiReady().checks.model.message}${aiReady().checks.model.retryAt ? ` It can be tried again at ${aiClock(aiReady().checks.model.retryAt)}.` : ''}`
                : 'Waiting for a device…')
            : `Working — step ${r.steps} of at most ${r.stepCap}.` })
        : [h('p', { class: 'ai-stop', text: aiStopText(r) }),
           detail ? h('p', { class: 'caption mt-sm', text: detail }) : null,
           // The raw record stays one click away: it is what an operator needs, and what support asks for.
           r.summary && r.summary !== detail
             ? h('details', { class: 'ai-raw mt-sm' },
                 h('summary', { class: 'caption', text: 'What the server recorded' }),
                 h('p', { class: 'mono caption', text: r.summary }))
             : null],
    // C8 where the failure is being read.
    r.status === 'failed' || (r.status === 'error' && r.steps > 0) ? aiExplainBlock(r.sessionId) : null,
  );
}

/**
 * AN EXPLORATION ENDS IN A REPORT, NOT A VERDICT (E2.5): the persona's own words and score, then what
 * it found on this run, evidence first, each opening the step that saw it.
 */
function aiReportCard(r) {
  const det = state.ai.detail?.aiRun?.id === r.id ? state.ai.detail : null;
  const found = det?.findings || [];
  const title = r.mode === 'crawl' ? 'The crawler’s map' : r.persona?.name ? `${r.persona.name}’s report` : 'Report';
  return card(title, { aside: aiStatusPill(r) },
    r.status === 'explored'
      ? [h('p', { text: r.summary || '' }),
         r.score ? h('p', { class: 'caption mt-sm', text: `Score: ${r.score}/10` }) : null,
         r.stopReason ? h('p', { class: 'caption', text: aiStopText(r) }) : null]
      : h('p', { class: 'ai-stop', text: aiStopText(r) }),
    r.persona?.settingsText ? h('p', { class: 'caption mono mt-sm', text: `Phone: ${r.persona.settingsText}` }) : null,
    found.length
      ? h('ul', { class: 'stack mt-md' }, found.map((f) => h('li', { class: 'stack tight ai-finding' },
          h('div', { class: 'row tight' }, aiEvidenceChip(f), h('span', { class: 'chip', text: f.severity }),
            h('button', { type: 'button', class: 'link', onclick: () => { state.ai.stepN = f.stepN; render(); } }, f.title)),
          h('p', { class: 'caption', text: `Expected: ${f.expected}. Saw: ${f.actual}` }))))
      : r.status === 'explored' ? h('p', { class: 'caption mt-md', text: 'No problems reported.' }) : null,
    r.mode === 'crawl' && r.crawl?.stallCalls
      ? h('p', { class: 'caption mt-sm', text: `Model calls on forms it could not get past: ${r.crawl.modelCalls} (at most ${r.crawl.stallCalls} form${r.crawl.stallCalls === 1 ? '' : 's'}). The robot’s own steps cost nothing.` })
      : null,
    r.appRef ? h('p', { class: 'caption mt-sm' }, h('a', { href: `#/ai/explore?build=${encodeURIComponent(r.appRef)}`, text: r.mode === 'crawl' ? 'This build’s screen map' : 'Every persona on this build' })) : null);
}

/**
 * EVERYTHING ELSE ABOUT THE RUN, COLLAPSED (proposal 11) — the whole task, who started it, the model,
 * the times and the cost. It was a seven-row table between the verdict and the steps, read by almost
 * nobody and scrolled past by everybody.
 */
/**
 * WHAT DROVE THE RUN (ADR-0046 phase 2). A saved test's run replays the route its last passing run
 * took, without AI; the model is asked only where the app no longer matches it.
 */
function aiRouteWords(r, det = {}) {
  const kept = det.routeKept ? `; kept as route version ${det.routeKept}` : '';
  if (r.planVersion) return `Replayed the saved route (version ${r.planVersion}); AI only where the app no longer matched${kept}`;
  if (det.routeKept) return `Driven by the AI${kept} — its next run replays it`;
  if (r.test) return 'Driven by the AI — kept as this test\'s route if it passes';
  return 'Driven by the AI — a one-off run keeps no route';
}

/**
 * WHAT A REPAIR CHANGED (ADR-0046 phase 2). A run that replayed a route, found the app changed and had
 * the AI take over writes the next version; this says, step by step, what is different — so a person
 * can tell "the button was renamed" from "the flow grew a step" before trusting the new route.
 */
/**
 * WHAT THE ROUTE CHECKED (E4.1), each one held or not. A known bug (`observed: failed`) that still fails
 * is the bug, as observed; one that holds is fixed. Anything else that fails broke since it held.
 */
function aiChecksCard(r) {
  if (!r.checks?.length) return null;
  const line = (c) => {
    const said = `\u201c${c.text}\u201d ${c.kind === 'visible' ? 'is on the screen' : 'is not on the screen'}`;
    const how = c.observed === 'failed' ? (c.held ? 'fixed' : 'known bug, still there') : (c.held ? 'holds' : 'broke');
    return h('li', { class: 'row tight' }, pill(how, c.held ? 'ok' : c.observed === 'failed' ? 'warn' : 'bad', { dot: false }), h('span', { text: said }));
  };
  return card('Checks', { aside: h('span', { class: 'caption', text: `${r.checks.filter((c) => c.held).length} of ${r.checks.length} hold` }) },
    h('ul', { class: 'stack tight' }, r.checks.map(line)),
    r.status === 'fixed' ? h('p', { class: 'caption mt-sm', text: 'Kept as a guard: from the next run, this check failing is a regression.' }) : null);
}

/** Which test accounts the run leased (ADR-0066), by label: where a failure happened, never what is in it. */
export function aiTestAccountsLine(det) {
  const held = det?.testAccounts;
  if (!held?.length) return null;
  return h('p', { class: 'caption ai-test-accounts' },
    `Signed in as ${held.map((a) => `${a.label ?? 'a removed account'} (pool ${a.pool})`).join(', ')}.`);
}

/**
 * THE RUN'S MODEL CALLS, IN ONE LINE (P0-6, ADR-0067): how many, what they read and wrote, what they
 * cost, how long the run waited on them, which models answered and which prompt they were given.
 * From the steps the farm recorded; the full trace is `GET /v1/ai/runs/:id/trace`.
 */
export function aiModelCallsLine(r, det) {
  const calls = (det?.steps || []).filter((s) => (s.tokens?.input || 0) > 0 || (s.tokens?.output || 0) > 0 || typeof s.modelMs === 'number');
  if (!calls.length) return null;
  const sum = (f) => calls.reduce((t, s) => t + (f(s) || 0), 0);
  const timed = calls.filter((s) => typeof s.modelMs === 'number');
  const models = [...new Set(calls.map((s) => s.by))];
  const n = (x) => Number(x).toLocaleString('en-IN');
  const parts = [
    `${calls.length} model call${calls.length === 1 ? '' : 's'}`,
    `${n(sum((s) => s.tokens?.input))} tokens in, ${n(sum((s) => s.tokens?.output))} out`,
    `₹${(Math.round(sum((s) => s.priceInr) * 100) / 100).toFixed(2)}`,
    timed.length ? `${(sum((s) => s.modelMs) / 1000).toFixed(1)} s waiting on ${timed.length === calls.length ? 'the model' : `${timed.length} timed calls`}` : null,
    models.length > 1 || (r.model && models[0] !== r.model) ? `answered by ${models.join(', ')}` : null,
    r.promptFingerprint ? `prompt ${r.promptFingerprint.slice(0, 8)}` : null,
  ].filter(Boolean);
  return h('p', { class: 'caption ai-model-calls', title: r.promptFingerprint ? `Prompt fingerprint ${r.promptFingerprint}` : undefined }, parts.join(' · '));
}

function aiRouteChangeCard(r, det) {
  const changes = det?.routeChanges;
  if (!changes?.length || !r.planVersion || !det.routeKept) return null;
  const mark = { changed: '~', added: '+', removed: '−' };
  return card(`Route repaired: version ${r.planVersion} → ${det.routeKept}`, {
    aside: h('span', { class: 'caption', text: `${changes.length} change${changes.length === 1 ? '' : 's'}` }),
  },
    h('ul', { class: 'ai-route-diff' }, changes.map((ch) => h('li', { class: `ai-route-${ch.kind}` },
      h('span', { class: 'mono', text: `${mark[ch.kind]} step ${ch.step} ` }),
      ch.kind === 'changed' ? `${ch.before} → ${ch.after}` : ch.kind === 'added' ? `added: ${ch.after}` : `dropped: ${ch.before}`))),
    h('p', { class: 'caption', text: 'The next run replays the new version without AI.' }));
}

function aiDetailsCard(r, build, det) {
  const active = AI_ACTIVE.has(r.status);
  return h('details', { class: 'card ai-details' },
    h('summary', { class: 'row between' },
      h('span', { class: 'micro', text: 'Details' }),
      h('span', { class: 'caption', text: `${aiMoney(r.costInr)} in AI steps · started by ${aiStartedBy(r)}` })),
    h('p', { class: 'micro mt-md', text: 'Task' }),
    h('p', { class: 'ai-task', text: r.prompt }),
    kv([
      ['Started by', aiStartedBy(r)],
      ['App build', build ? `${aiBuildLabel(build)} · ${build.packageName}` : (r.appRef || 'None — what was on the device')],
      ['Steps', `${r.steps} of at most ${r.stepCap}`],
      ['Route', aiRouteWords(r, det)],
      ['Cost', `${aiMoney(r.costInr)} in AI steps`],
      ['Model', r.model, true],
      ['Started', r.startedAt ? when(r.startedAt) : '—'],
      ['Ended', r.endedAt ? `${when(r.endedAt)} · took ${lengthInWords(r.startedAt || r.createdAt, r.endedAt)}` : (active ? 'still running' : '—')],
    ]));
}

/**
 * THE STEPS, ONE LINE EACH (proposal 12). Every step's reasoning at once was a wall of prose; it is
 * shown for the CHOSEN step, under its line, with an error in plain words and the device's own text
 * one click further. Choosing a step is also what moves the screen beside it.
 */
function aiTimeline(steps, chosen, active) {
  return card('Steps', { aside: h('span', { class: 'caption', text: steps.length ? '← → walk the screens' : '' }) },
    steps.length
      ? h('ol', { class: 'ai-steps' }, steps.map((s) => {
          const failed = aiStepFailed(s);
          const on = chosen?.n === s.n;
          const said = aiActionText(s.action, failed);
          return h('li', { class: `ai-step${on ? ' on' : ''}${failed ? ' miss' : ''}` },
            h('button', {
              type: 'button', class: 'ai-step-btn', 'aria-current': on ? 'step' : null,
              'aria-label': `Step ${s.n}: ${said}`,
              onclick: () => { state.ai.stepN = s.n; render(); },
            },
              h('span', { class: 'ai-step-n', text: String(s.n) }),
              h('span', { class: 'row tight shrink' },
                h('strong', { text: said }),
                failed ? pill('did not work', 'warn', { dot: false }) : null,
                // Who took it (ADR-0046): the saved route, with no AI; or a rule, for a prompt no model saw.
                s.by === 'replay' ? h('span', { class: 'chip', text: 'replayed', title: 'From the saved route — no AI call' }) : null,
                s.by === 'rule' ? h('span', { class: 'chip', text: 'by rule', title: 'Answered by MFARM — no AI call' }) : null,
                s.phase !== 'act' ? h('span', { class: 'chip', text: s.phase }) : null,
                ...aiSignalChips(s.signals))),
            on ? aiStepBody(s, failed) : null);
        }))
      : h('p', { class: 'caption', text: active ? 'The first step appears once a device is ready.' : 'No steps were taken.' }),
  );
}

function aiStepBody(s, failed) {
  const thought = aiThought(s.thought);
  const raw = String(s.result || '').replace(/^failed:\s*/, '');
  const words = failed ? aiStepErrorWords(s) : null;
  const note = !failed && s.result && !['ok', 'passed', 'failed'].includes(s.result) ? s.result : null;
  return h('div', { class: 'ai-step-body' },
    thought ? h('p', { class: 'caption ai-thought', text: thought }) : null,
    words ? h('p', { class: 'ai-step-err', text: words }) : null,
    failed && raw && raw !== words
      ? h('details', { class: 'ai-raw' },
          h('summary', { class: 'caption', text: 'What the device said' }),
          h('p', { class: 'mono caption', text: raw }))
      : null,
    note ? h('p', { class: 'caption mono', text: note }) : null,
    aiSignalList(s.signals));
}

/**
 * WHAT THE SCREEN SHOWED WITHOUT A MODEL (ADR-0064 §4): a crash or a not-responding dialog the system
 * drew, the app gone after a tap, and the accessibility check. Read from the step's `signals`; a step
 * recorded before migration 076 has none and shows nothing.
 */
const AI_CRASH_WORDS = {
  crash: ['crash', 'The app crashed: the system said so, in its log or its \u201chas stopped\u201d dialog.'],
  anr: ['not responding', 'The app stopped responding: the system said so, in its log or its \u201cisn\u2019t responding\u201d dialog.'],
  gone: ['app gone', 'The app under test was no longer running after this step, and nothing the run did explains it.'],
};

function aiSignalChips(sig) {
  if (!sig) return [];
  const out = [];
  const crash = AI_CRASH_WORDS[sig.crash];
  if (crash) out.push(pill(crash[0], 'bad', { dot: false, title: crash[1] }));
  if (sig.frozen) out.push(pill(`froze ${(sig.frozen / 1000).toFixed(1)} s`, 'warn', { dot: false, title: aiFrozenWords(sig.frozen) }));
  const a = sig.a11y;
  const n = a ? (a.unnamed?.length || 0) + (a.small?.length || 0) : 0;
  if (n) out.push(h('span', { class: 'chip', text: `a11y ${n}`, title: 'Controls a screen reader cannot name, or too small to tap' }));
  return out;
}

const aiFrozenWords = (ms) => `The screen took ${(ms / 1000).toFixed(1)} s to read after this step: the app was not answering.`;

function aiSignalList(sig) {
  if (!sig || (!sig.a11y && !sig.crash && !sig.app && !sig.frozen)) return null;
  const crash = AI_CRASH_WORDS[sig.crash];
  const a = sig.a11y;
  const where = (e) => `at ${Math.round(e.x + e.width / 2)},${Math.round(e.y + e.height / 2)}`;
  return h('div', { class: 'ai-signals' },
    crash ? h('p', { class: 'ai-step-err', text: crash[1] }) : null,
    sig.fault ? h('p', { class: 'caption mono', text: sig.fault.at ? `${sig.fault.exception} at ${sig.fault.at}` : sig.fault.exception }) : null,
    sig.frozen ? h('p', { class: 'caption', text: aiFrozenWords(sig.frozen) }) : null,
    sig.app === 'background' ? h('p', { class: 'caption', text: 'The app under test was in the background after this step.' }) : null,
    a?.unnamed?.length
      ? h('p', { class: 'caption', text: `No name a screen reader can read: ${a.unnamed.length} control${a.unnamed.length === 1 ? '' : 's'} `
          + `(${a.unnamed.map(where).join('; ')}).` })
      : null,
    a?.small?.length
      ? h('p', { class: 'caption', text: `Smaller than ${a.min} ${a.unit} to tap: `
          + a.small.map((e) => `${e.name ? `\u201c${e.name}\u201d ` : ''}${e.size.w}\u00d7${e.size.h} ${a.unit} ${where(e)}`).join('; ') + '.' })
      : null);
}

/**
 * A STEP'S FAILURE IN WORDS. The device answers in WebDriver — "The requested resource could not be
 * found" — which is true and tells a person nothing about their app. Read by the step's tool as well
 * as the text, because the same 404 means "not on the screen" for a tap and "no field to type into"
 * for typing (the farm's first typing runs, 2026-09-26). The device's own words stay one click away.
 */
function aiStepErrorWords(s) {
  const raw = String(s?.result || '').replace(/^failed:\s*/, '');
  const tool = s?.action?.tool;
  if (/could not be found|no such element|\b404\b/i.test(raw)) {
    return tool === 'type_text' ? 'There was no text field ready to type into.' : 'What it tried to use was not on the screen.';
  }
  if (/stale element/i.test(raw)) return 'The screen changed before the step could act on it.';
  if (/invalid session id|session (?:is )?(?:ended|deleted|not found)/i.test(raw)) return 'The device session had ended.';
  if (/timed? ?out/i.test(raw)) return 'The device took too long to answer.';
  if (/not interactable|not clickable|intercepted/i.test(raw)) return 'It was on the screen, but could not be used.';
  if (/is off the \d+x\d+ screen/.test(raw)) return 'It aimed outside the screen.';
  if (/there is no element \[/.test(raw)) return 'It named an element this screen does not have.';
  return raw.split(/(?<=[.!?])\s/)[0] || 'The step did not work.';
}

/** The screen at the chosen step, where the agent touched it, and the way to the recording. */
function aiScreenCard(r, steps, chosen, active) {
  // Previous / Next walk the steps that HAVE a screen, so neither ever lands on a blank panel.
  const shots = steps.filter((s) => s.screenshotUrl);
  const at = chosen ? shots.indexOf(chosen) : -1;
  const stepper = shots.length > 1
    ? h('span', { class: 'row tight' },
        btn('Previous', 'tiny ghost', () => aiStepBy(-1), { disabled: at <= 0, title: 'The screen before (←)' }),
        btn('Next', 'tiny ghost', () => aiStepBy(1), { disabled: at < 0 || at >= shots.length - 1, title: 'The screen after (→)' }))
    : null;
  const legend = chosen?.screenshotUrl ? aiMarkLegend(chosen.action, r.platform) : null;
  return card(chosen ? `Screen at step ${chosen.n}` : 'Screen', { aside: stepper },
    chosen?.screenshotUrl
      ? aiShot(chosen, r.platform)
      : h('p', { class: 'caption', text: active ? 'No screenshot yet.' : 'No screenshot was taken.' }),
    legend ? h('p', { class: 'caption mt-sm', text: legend }) : null,
    // Proposal 14: in a panel beside the steps, not a jump to the session cockpit.
    r.sessionId
      ? h('p', { class: 'mt-sm' }, btn('Recording & log', 'tiny', () => openAiPanel(r, 'recording'),
          { title: 'The recording and the device log, in a panel beside the steps' }))
      : null);
}

/**
 * WHERE THE AGENT TOUCHED THE SCREEN (proposal 13): the element it chose, outlined, and the point
 * its tap landed, dotted — in the screenshot's own proportions, so the marks sit on the pixels the
 * step talks about.
 *
 * THE COORDINATES ARE THE DEVICE'S: pixels on Android, POINTS on iOS, where the image is two or three
 * times larger. A step recorded since 2026-09-27 carries the size they are measured against
 * (`action.screen`); an older Android step is measured against the image itself, which is the same
 * thing there. An older iOS step gets no marks rather than marks in the wrong place.
 */
function aiShot(step, platform) {
  const img = h('img', { class: 'ai-shot', src: step.screenshotUrl, alt: `The device screen at step ${step.n}` });
  const marks = aiMarks(step.action);
  if (!marks.length) return img;
  const wrap = h('div', { class: 'ai-shot-wrap' }, img);
  const place = (w, hh) => { for (const m of marks) wrap.append(aiMarkNode(m, w, hh)); };
  const screen = step.action?.screen;
  if (screen?.width > 0 && screen?.height > 0) place(screen.width, screen.height);
  else if (platform !== 'ios') {
    img.addEventListener('load', () => { if (img.naturalWidth) place(img.naturalWidth, img.naturalHeight); });
  }
  return h('div', { class: 'ai-shot-frame' }, wrap);
}

/** What a step touched, as shapes in the device's coordinates. Empty for steps that touch nothing. */
export function aiMarks(action) {
  if (!action) return [];
  const t = action.target;
  const i = action.input || {};
  const out = [];
  const box = t && Number(t.width) > 0 && Number(t.height) > 0;
  if (box && (action.tool === 'tap_element' || action.tool === 'type_text')) {
    out.push({ kind: 'box', x: Number(t.x), y: Number(t.y), w: Number(t.width), h: Number(t.height) });
  }
  if (action.tool === 'tap_element' && box) {
    out.push({ kind: 'tap', x: Number(t.x) + Number(t.width) / 2, y: Number(t.y) + Number(t.height) / 2 });
  }
  if (action.tool === 'tap_point' && Number.isFinite(Number(i.x)) && Number.isFinite(Number(i.y))) {
    out.push({ kind: 'tap', x: Number(i.x), y: Number(i.y) });
  }
  return out;
}

function aiMarkNode(m, width, height) {
  const pct = (v, of) => `${Math.max(0, Math.min(100, (v / of) * 100)).toFixed(2)}%`;
  return m.kind === 'box'
    ? h('span', { class: 'ai-mark-box', 'aria-hidden': 'true',
        style: { left: pct(m.x, width), top: pct(m.y, height), width: pct(m.w, width), height: pct(m.h, height) } })
    : h('span', { class: 'ai-mark-tap', 'aria-hidden': 'true', style: { left: pct(m.x, width), top: pct(m.y, height) } });
}

/** One sentence saying what the marks are — only when there are marks, and only ones that are placed. */
function aiMarkLegend(action, platform) {
  const marks = aiMarks(action);
  if (!marks.length || (platform === 'ios' && !action?.screen)) return null;
  const name = aiTargetName(action);
  if (action.tool === 'type_text') return `Outlined: the field it typed into${name ? `, “${name}”` : ''}.`;
  if (action.tool === 'tap_point') return 'The dot is where it tapped.';
  return `Outlined: ${name ? `“${name}”, ` : ''}the element it chose. The dot is where its tap landed.`;
}

/* ----------------------------------------------------- recording & log, beside the run (14) */

function openAiPanel(r, tab) {
  state.ai.panel = { runId: r.id, sessionId: r.sessionId, tab };
  if (state.artifacts.sessionId !== r.sessionId || !state.artifacts.loaded) void loadArtifacts(r.sessionId).then(scheduleRender);
  render();
}

function closeAiPanel() {
  state.ai.panel = null;
  render();
}

/**
 * WHY A RUN HAS NO RECORDING, in words true on every farm. A farm keeps the recordings of FAILED runs
 * unless it is set to keep them all, so a passed run normally has none — found on the farm 2026-09-27,
 * where a passed run's panel blamed the farm's settings and the retention window instead.
 */
export function noRecordingWords(run) {
  return run?.status === 'passed'
    ? 'No recording was kept: this run passed, and a farm keeps the recordings of failed runs unless it is '
      + 'set to keep them all. The log is here.'
    : 'No recording was kept for this run — recording may be off on this farm, or it has passed its '
      + 'retention window. The log may still be there.';
}

/**
 * RECORDING & LOG IN A PANEL BESIDE THE RUN (proposal 14). "Recording & log" used to leave for the
 * session cockpit, which is built for driving a device and is a great deal to take in for a run
 * that has finished.
 *
 * PAINTED OUTSIDE `#main`, into slots `render()` never replaces. A render rebuilds the page wholesale,
 * and a `<video>` taken out of the document PAUSES — so choosing a step while the recording played
 * would have stopped it. The recording is rebuilt only when what it shows changes; the log is cheap
 * and is rebuilt on every paint, so its filters answer as they are typed.
 */
const aiPanelSlots = { head: null, body: null, foot: null, key: '' };

export function paintAiPanel() {
  const box = $('ai-panel');
  const p = state.ai.panel;
  const run = state.route.name === 'airun' && p && state.ai.detail?.aiRun?.id === p.runId ? state.ai.detail.aiRun : null;
  // The page makes room for it on a wide screen (console.css), rather than being covered by it:
  // on the farm the run's own title was cut off behind the recording (2026-09-27).
  $('console').classList[run ? 'add' : 'remove']('ai-panel-open');
  if (!run) {
    if (!box.hidden) {
      box.hidden = true;
      box.replaceChildren();
      Object.assign(aiPanelSlots, { head: null, body: null, foot: null, key: '' });
    }
    return;
  }
  if (!aiPanelSlots.head) {
    aiPanelSlots.head = h('div', { class: 'ai-panel-head' });
    aiPanelSlots.body = h('div', { class: 'ai-panel-body' });
    aiPanelSlots.foot = h('div', { class: 'ai-panel-foot' });
    box.replaceChildren(aiPanelSlots.head, aiPanelSlots.body, aiPanelSlots.foot);
  }
  box.hidden = false;

  aiPanelSlots.head.replaceChildren(
    h('p', { class: 'micro', text: 'This run’s device session' }),
    h('div', { class: 'row tight lensrow', role: 'tablist', 'aria-label': 'Recording and log' },
      [['recording', 'Recording'], ['log', 'Log']].map(([k, label]) => h('button', {
        type: 'button', role: 'tab', 'aria-selected': String(p.tab === k), class: `lens${p.tab === k ? ' on' : ''}`,
        onclick: () => { state.ai.panel = { ...p, tab: k }; render(); },
      }, label))),
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'btn tiny ghost', title: 'Close (Esc)', 'aria-label': 'Close', onclick: closeAiPanel }, icon('x', 14)));

  const mine = state.artifacts.sessionId === p.sessionId && state.artifacts.loaded;
  if (p.tab === 'recording') {
    const video = mine ? state.artifacts.items.find((a) => a.kind === 'video') : null;
    const key = `rec:${p.sessionId}:${video ? video.id : mine ? 'none' : 'loading'}`;
    if (key !== aiPanelSlots.key) {
      aiPanelSlots.key = key;
      aiPanelSlots.body.replaceChildren(!mine
        ? h('p', { class: 'caption', text: 'Loading…' })
        : video
          ? videoPlayer(video, [])
          : h('p', { class: 'caption', text: noRecordingWords(run) }));
    }
  } else {
    aiPanelSlots.key = '';
    aiPanelSlots.body.replaceChildren(mine ? capturedLogCard({ id: p.sessionId }) : h('p', { class: 'caption', text: 'Loading…' }));
  }

  aiPanelSlots.foot.replaceChildren(btn('Open the whole device session', 'tiny ghost', () => {
    state.ai.cameFrom = { sessionId: p.sessionId, runId: run.id, prompt: run.prompt };
    state.ai.panel = null;
    go(`#/sessions/${p.sessionId}`);
  }, { title: 'Every WebDriver command, the log and the recording, in the session view' }));
}

/* --------------------------------------------------------------- a run finished elsewhere (20) */

/**
 * A RUN SOMEBODY STARTED, FINISHING WHILE THEY LOOK AT SOMETHING ELSE (proposal 20).
 *
 * A run takes minutes. Nobody should have to sit on its page, or keep going back to the list, to learn
 * how it ended — so the runs this tab started, or watched while they were moving, are checked on the
 * poll wherever the person is, and each one's end is said once, with a way to it. On the run's own
 * page the verdict is already on screen, so nothing is said there.
 */
function watchAiRun(id, label) {
  if (id) state.ai.watch[id] = aiClip(label, 90);
}

export async function checkWatchedRuns() {
  const ids = Object.keys(state.ai.watch);
  if (!ids.length) return;
  let runs = state.ai.runs;
  // The list is already fresh on its own page — the poll just reloaded it. Anywhere else, one read.
  if (state.route.name !== 'ai') {
    try {
      runs = (await api('/v1/ai/runs?limit=25')).aiRuns || [];
    } catch {
      return;
    }
  }
  for (const id of ids) {
    const r = runs.find((x) => x.id === id);
    if (!r || AI_ACTIVE.has(r.status)) continue;
    const label = state.ai.watch[id];
    delete state.ai.watch[id];
    if (state.route.name === 'airun' && state.route.id === id) continue;
    const [verdict, tone] = {
      passed: ['passed', 'ok'], failed: ['failed', 'bad'], cancelled: ['was cancelled', ''],
    }[r.status] || ['ended without a verdict', 'warn'];
    toast(`AI run ${verdict}`, label, tone, { key: `ai-done-${id}`, action: { label: 'Open', onclick: () => go(`#/ai/${id}`) } });
  }
}

/**
 * "Run again": the same task, mode, platform AND BUILD, back in the form to be checked and started.
 * It used to clear the build, so a run against an uploaded app came back as a run against whatever
 * happened to be on the device — the one thing the person was testing, silently gone.
 */
async function aiRunAgain(r) {
  const build = aiBuildOf(r.appRef);
  // A release check again is the same build's screens, as they are listed now (ADR-0068).
  if (r.mode === 'capture') {
    if (r.appRef) await startReleaseCheck(r.appRef);
    return;
  }
  // A crawl again is another crawl of the same build (E3.3): there is nothing to edit.
  if (r.mode === 'crawl') {
    if (r.appRef) await startCrawl(build ? build.id : r.appRef);
    return;
  }
  // An exploration again is the same persona on the same brief: its form, not a task's.
  if (r.mode === 'explore') {
    const said = r.prompt && !/^Explore the app as /.test(r.prompt) ? r.prompt : '';
    state.ai.explore.form = { ...state.ai.explore.form, build: build ? build.id : (r.appRef || ''),
      personas: r.persona?.id ? [r.persona.id] : [], brief: r.brief || 'explore', focus: said, busy: false };
    toast('Copied into a new exploration', 'Check the personas, then press Start exploring.', '');
    go('#/ai/explore');
    return;
  }
  // The page shows the task MASKED; the edit box needs it whole, or the new run would type "••••".
  let prompt = r.prompt;
  if (r.secretsHidden) {
    try {
      prompt = (await api(`/v1/ai/runs/${encodeURIComponent(r.id)}/prompt`)).prompt;
    } catch (e) {
      toast('Could not copy the hidden values', `${e.message} The task is copied with them masked — type them again.`, 'bad');
    }
  }
  state.ai.draft = {
    ...state.ai.draft, prompt, profile: r.profile, platform: r.platform,
    appId: build ? build.id : '', region: r.region || '',
  };
  toast('Copied into a new run', 'Check the task, then press Start AI run.', '');
  go('#/ai/new');
  setTimeout(() => document.getElementById('ai-prompt')?.focus(), 0);
}

/**
 * "Save as a test" (C6), under the prompt. Collapsed to one link until asked for, because most runs
 * are one-off questions and a name field on every one would make them feel like paperwork.
 *
 * The package a saved test is ABOUT comes from the build picked above — that is what "Run again"
 * resolves to `@latest` and what an upload is matched against — so run-on-upload is offered only
 * once a build is chosen, rather than as a checkbox that the server would refuse.
 */
function aiSaveRow(off) {
  const sv = state.ai.save;
  const d = state.ai.draft;
  const build = state.apps.find((a) => a.id === d.appId) || null;
  if (!sv.open) {
    return h('p', { class: 'caption mt-sm' },
      btn('Save as a test\u2026', 'tiny ghost', () => { state.ai.save = { ...sv, open: true }; render(); },
        { disabled: off || !d.prompt.trim(), title: 'Keep this prompt as a named test you can run again in one click' }));
  }
  return h('div', { class: 'inset stack tight mt-sm' },
    h('label', { class: 'micro', for: 'ai-test-name', text: 'Test name' }),
    h('input', {
      class: 'field', id: 'ai-test-name', maxlength: '120', autocomplete: 'off', value: sv.name,
      placeholder: 'e.g. Checkout smoke',
      oninput: (e) => { state.ai.save = { ...state.ai.save, name: e.target.value }; },
    }),
    build
      ? h('label', { class: 'row tight caption' },
          h('input', {
            type: 'checkbox', checked: sv.runOnUpload,
            onchange: (e) => { state.ai.save = { ...state.ai.save, runOnUpload: e.target.checked }; },
          }),
          `Run it on every new build of ${build.packageName}`)
      : h('p', { class: 'caption', text: 'Pick an app build above to be able to run it on every new upload.' }),
    h('span', { class: 'row tight' },
      btn(sv.busy ? 'Saving\u2026' : 'Save test', '', () => void saveAiTest(), { disabled: sv.busy || !sv.name.trim() }),
      btn('Cancel', 'ghost', () => { state.ai.save = { open: false, name: '', runOnUpload: false, busy: false }; render(); })),
  );
}

/** What a test's route checks (E4.1): the known bugs it keeps, and the guards a fix left behind. */
function aiTestCheckChips(t) {
  const checks = t.checks || [];
  const known = checks.filter((c) => c.observed === 'failed');
  const guards = checks.filter((c) => c.observed !== 'failed');
  const list = (cs) => cs.map((c) => `\u201c${c.text}\u201d ${c.kind === 'visible' ? 'on' : 'not on'} the screen`).join('; ');
  return [
    known.length ? h('span', { class: 'chip', text: known.length === 1 ? 'known bug' : `${known.length} known bugs`, title: `Fails as observed until fixed: ${list(known)}` }) : null,
    guards.length ? h('span', { class: 'chip', text: `guards ${guards.length}`, title: `Must keep holding: ${list(guards)}` }) : null,
  ];
}

function aiTestsCard(off) {
  const ai = state.ai;
  if (!ai.testsLoaded || !ai.tests.length) return null;
  // One sentence for the whole card, not a tooltip on each button: the reason is the same for all —
  // except that a test with a saved route needs no model, so a model that is down does not stop it.
  const blocked = aiBlocked();
  const replayBlocked = aiBlocked('replay');
  const replays = (t) => t.replay !== false && Boolean(t.routeVersion);
  const routed = ai.tests.some(replays);
  const pausedWords = blocked && blocked !== replayBlocked && routed
    ? `Paused: ${blocked.message} Tests with a saved route still run — they replay it without AI.`
    : blocked ? `Paused: ${blocked.message}` : null;
  return card('Saved tests', { aside: h('span', { class: 'caption', text: `${ai.tests.length}` }) },
    pausedWords ? h('p', { class: 'caption ai-row-why mb-sm', text: pausedWords }) : null,
    h('div', { class: 'stack' }, ai.tests.map((t) => (ai.edit?.id === t.id ? aiTestEditor(t) : h('div', { class: 'inset row between fit' },
      h('div', { class: 'stack tight shrink' },
        h('span', { class: 'row tight' },
          h('strong', { text: t.name }),
          h('span', { class: 'chip', text: t.profile === 'pro' ? 'Pro' : 'Flash' }),
          t.runOnUpload ? h('span', { class: 'chip', text: 'every upload', title: `Runs on each new build of ${t.appPackage}` }) : null,
          t.replay === false
            ? h('span', { class: 'chip', text: 'AI every run', title: 'Never replays: the AI drives every run, looking at each build afresh' })
            : t.routeVersion ? h('span', { class: 'chip', text: `route v${t.routeVersion}`, title: 'Its next run replays the route its last pass took — no AI, unless the app changed' }) : null,
          ...aiTestCheckChips(t)),
        h('p', { class: 'caption ai-row-prompt', text: t.prompt.length > 140 ? `${t.prompt.slice(0, 140)}…` : t.prompt }),
        // The last ten verdicts, newest first — "has this been passing?" at a glance.
        t.recent.length
          ? h('span', { class: 'row tight', 'aria-label': 'Recent results, newest first' },
              t.recent.map((r) => h('button', {
                type: 'button', class: `ai-dot ${r.status}`, title: `${r.status} · ${when(r.at)}`,
                'aria-label': `${r.status}, ${when(r.at)}`, onclick: () => go(`#/ai/${r.id}`),
              })))
          : h('span', { class: 'caption', text: 'Never run' }),
      ),
      h('span', { class: 'row tight' },
        // A test with a route needs no model at all (E4.1): a farm with none still runs the bugs it keeps.
        btn('Run', '', () => void runAiTest(t), {
          disabled: (off && !replays(t)) || Boolean(replays(t) ? replayBlocked : blocked),
          title: (replays(t) ? replayBlocked : blocked)?.message || null,
        }),
        btn('Edit', 'tiny ghost', () => void editAiTest(t), { disabled: off || Boolean(ai.edit), title: 'Change its name, task, mode or run-on-upload' }),
        btn('Archive', 'tiny ghost', () => void archiveAiTest(t), { title: 'Hide it; its past runs keep its name' })),
    )))));
}

/**
 * EDITING A SAVED TEST IN PLACE (2026-09-27, proposal 18). It could only be Run or Archived, so a
 * typo in a task meant archiving the test — and its history with it — and saving a new one.
 *
 * A task with hidden values is read back WHOLE before the box opens: the list shows it masked, and a
 * box started from the masked text would save "••••" over the PIN. The server refuses that too.
 */
function aiTestEditor(t) {
  const ed = state.ai.edit;
  const set = (patch) => { state.ai.edit = { ...state.ai.edit, ...patch }; };
  return h('div', { class: 'inset stack tight' },
    h('label', { class: 'micro', for: 'ai-edit-name', text: 'Test name' }),
    h('input', {
      class: 'field', id: 'ai-edit-name', maxlength: '120', autocomplete: 'off', value: ed.name,
      oninput: (e) => set({ name: e.target.value }),
    }),
    h('label', { class: 'micro mt-sm', for: 'ai-edit-prompt', text: 'What should happen' }),
    ed.loading
      ? h('p', { class: 'caption', text: 'Reading the whole task…' })
      : h('textarea', {
          class: 'field ai-prompt', id: 'ai-edit-prompt', rows: '4', maxlength: '4000',
          oninput: (e) => set({ prompt: e.target.value }),
        }, ed.prompt),
    h('div', { class: 'row lensrow mt-sm', role: 'radiogroup', 'aria-label': 'Mode' },
      ['flash', 'pro'].map((k) => h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(ed.profile === k), class: `lens${ed.profile === k ? ' on' : ''}`,
        onclick: () => { set({ profile: k }); render(); },
      }, k === 'flash' ? 'Flash' : 'Pro'))),
    t.appPackage
      ? h('label', { class: 'row tight caption' },
          h('input', { type: 'checkbox', checked: ed.runOnUpload, onchange: (e) => set({ runOnUpload: e.target.checked }) }),
          `Run it on every new build of ${t.appPackage}`)
      : null,
    // ADR-0046: a regression check replays its route; an exploratory test asks the AI every time.
    h('label', { class: 'row tight caption' },
      h('input', { type: 'checkbox', checked: ed.replay !== false, onchange: (e) => set({ replay: e.target.checked }) }),
      'Replay its saved route without AI — off: the AI drives every run, looking at each build afresh'),
    h('span', { class: 'row tight mt-sm' },
      btn(ed.busy ? 'Saving…' : 'Save changes', 'primary', () => void saveAiTestEdit(t),
        { disabled: ed.busy || ed.loading || !ed.name.trim() || !ed.prompt.trim() }),
      btn('Cancel', 'ghost', () => { state.ai.edit = null; render(); })),
    h('p', { class: 'caption', text: 'Its past runs keep the task they ran; the next run uses this one.' }),
  );
}

async function editAiTest(t) {
  state.ai.edit = { id: t.id, name: t.name, prompt: t.prompt, profile: t.profile, runOnUpload: t.runOnUpload,
    replay: t.replay !== false, busy: false, loading: Boolean(t.secretsHidden) };
  render();
  if (!t.secretsHidden) return;
  try {
    const out = await api(`/v1/ai/tests/${encodeURIComponent(t.id)}/prompt`);
    if (state.ai.edit?.id === t.id) state.ai.edit = { ...state.ai.edit, prompt: out.prompt, loading: false };
  } catch (e) {
    state.ai.edit = null;
    toast('Could not open the test for editing', `${e.message} Its task has hidden values, and editing the `
      + 'masked text would save the dots in place of them.', 'bad');
  }
  render();
}

async function saveAiTestEdit(t) {
  const ed = state.ai.edit;
  state.ai.edit = { ...ed, busy: true };
  render();
  try {
    await api(`/v1/ai/tests/${encodeURIComponent(t.id)}`, {
      method: 'PATCH',
      body: {
        name: ed.name.trim(), prompt: ed.prompt.trim(), profile: ed.profile, replay: ed.replay !== false,
        ...(t.appPackage ? { runOnUpload: ed.runOnUpload } : {}),
      },
    });
    toast('Test saved', `“${ed.name.trim()}” is updated. Its next run uses the new task.`, 'ok');
    state.ai.edit = null;
    state.ai.testsLoaded = false;
    await loadAiTests();
  } catch (e) {
    if (state.ai.edit) state.ai.edit = { ...state.ai.edit, busy: false };
    toast('Could not save the test', e.message, 'bad');
  }
  render();
}

async function saveAiTest() {
  const sv = state.ai.save;
  const d = state.ai.draft;
  const build = state.apps.find((a) => a.id === d.appId) || null;
  state.ai.save = { ...sv, busy: true };
  render();
  try {
    await api('/v1/ai/tests', {
      method: 'POST',
      body: {
        name: sv.name.trim(), prompt: d.prompt.trim(), profile: d.profile, platform: d.platform,
        ...(d.region ? { region: d.region } : {}),
        ...(build ? { appPackage: build.packageName, runOnUpload: sv.runOnUpload } : {}),
      },
    });
    toast('Test saved', sv.runOnUpload && build
      ? `\u201c${sv.name.trim()}\u201d runs on every new build of ${build.packageName}.`
      : `\u201c${sv.name.trim()}\u201d is in Saved tests.`, 'ok');
    state.ai.save = { open: false, name: '', runOnUpload: false, busy: false };
    state.ai.testsLoaded = false;
    await loadAiTests();
  } catch (e) {
    state.ai.save = { ...state.ai.save, busy: false };
    toast('Could not save the test', e.message, 'bad');
  }
  render();
}

async function runAiTest(t) {
  try {
    const out = await api(`/v1/ai/tests/${encodeURIComponent(t.id)}/run`, { method: 'POST', body: {} });
    toast('AI run queued', `\u201c${t.name}\u201d starts as soon as a device is free.`, 'ok');
    watchAiRun(out.aiRun.id, t.name);
    state.ai.loaded = false;
    state.ai.testsLoaded = false;
    go(`#/ai/${out.aiRun.id}`);
  } catch (e) {
    toast(`Could not run \u201c${t.name}\u201d`, e.message, 'bad');
  }
}

async function archiveAiTest(t) {
  try {
    await api(`/v1/ai/tests/${encodeURIComponent(t.id)}/archive`, { method: 'POST' });
    toast('Test archived', `\u201c${t.name}\u201d is hidden. Its past runs keep its name.`, '');
    state.ai.testsLoaded = false;
    await loadAiTests();
  } catch (e) {
    toast('Could not archive the test', e.message, 'bad');
  }
}

async function loadAiTests() {
  if (state.ai.testsLoading) return;
  state.ai = { ...state.ai, testsLoading: true };
  try {
    const out = await api('/v1/ai/tests');
    state.ai = { ...state.ai, tests: out.aiTests || [], testsLoaded: true, testsLoading: false };
  } catch {
    state.ai = { ...state.ai, tests: [], testsLoaded: true, testsLoading: false };
  }
  scheduleRender();
}

const AI_VERDICT_TEXT = {
  app_bug: ['Looks like an app bug', 'bad'],
  test_bug: ['Looks like a test bug', 'warn'],
  environment: ['Looks like the device or network', 'warn'],
  unknown: ['Not enough evidence to say', ''],
};

/**
 * "Explain this failure" (C8), under a failed result — wherever a failure is shown.
 *
 * A diagnosis already bought for this session is SHOWN, never re-bought by rendering: the GET is
 * free and runs once per session per page; only the button spends, and it says what it costs (from
 * `/v1/ai/pricing`, like every price in the AI line). Hidden entirely on a farm with AI off, because
 * a button that can only answer "not configured" is noise on every failure.
 */
function aiExplainBlock(sessionId) {
  if (!sessionId) return null;
  const ai = state.ai;
  if (!ai.pricing && !ai.pricingLoading) void loadAiPricing();
  if (ai.pricing && ai.pricing.configured === false) return null;
  const d = ai.diag[sessionId] || (ai.diag[sessionId] = { items: [], loaded: false, loading: false, busy: false });
  if (!d.loaded && !d.loading) void loadDiagnoses(sessionId);
  const latest = d.items[0];
  if (latest) {
    const [label, tone] = AI_VERDICT_TEXT[latest.verdict] || AI_VERDICT_TEXT.unknown;
    return h('div', { class: 'inset stack tight ai-diag' },
      h('p', { class: 'row tight' }, h('span', { class: 'glyph' }, icon('ai', 14)), pill(label, tone),
        h('span', { class: 'caption', text: `AI \u00b7 ${when(latest.createdAt)}` })),
      h('p', { text: latest.summary }),
      latest.evidence?.length
        ? h('ul', { class: 'ai-evidence' }, latest.evidence.map((e) => h('li', { class: 'mono', text: e })))
        : null,
      latest.suggestedFix ? h('p', { class: 'caption' }, h('span', { class: 'micro', text: 'Suggested fix ' }), latest.suggestedFix) : null,
      latest.verdict === 'app_bug' ? draftFromDiagnosisRow(latest, d) : null,
    );
  }
  const price = ai.pricing?.diagnoseEstimateInr;
  const blocked = aiBlocked('explain');
  return h('p', { class: 'row tight wrap' },
    btn(d.busy ? 'Reading the evidence\u2026' : 'Explain this failure', 'tiny', () => void explainFailure(sessionId), {
      disabled: d.busy || !d.loaded || Boolean(blocked),
      title: blocked?.message || 'AI reads the failure, the last commands, the log and the screen, and says whose problem it is',
    }),
    blocked
      ? h('span', { class: 'caption ai-row-why', text: `Not available right now: ${blocked.message}` })
      : price !== undefined ? h('span', { class: 'caption', text: `About ${aiMoney(price)} from the AI budget` }) : null);
}

/**
 * "Draft a bug" (ADR-0065): a person who read an app-bug diagnosis sends it to the approval queue,
 * where it waits like an exploration's draft. Nothing drafts on its own.
 */
export const DRAFTED_WORDS = {
  created: 'Drafted. It waits for a person in Approvals before anything is filed.',
  joined: 'It joined the waiting draft of the same failing test, as one more time it was seen.',
  already: 'This diagnosis is already drafted.',
};
function draftFromDiagnosisRow(diag, d) {
  const done = (d.drafted || {})[diag.id];
  if (done) return h('p', { class: 'row tight caption' }, DRAFTED_WORDS[done], ' ', h('a', { href: '#/ai/approvals', text: 'Open Approvals' }));
  return h('p', { class: 'row tight' }, btn(d.drafting ? 'Drafting…' : 'Draft a bug', 'tiny', () => void draftFromDiagnosisFromConsole(diag, d), { disabled: Boolean(d.drafting) }),
    h('span', { class: 'caption', text: 'A person decides in Approvals; nothing is filed before that.' }));
}

export async function draftFromDiagnosisFromConsole(diag, d) {
  d.drafting = true;
  render();
  try {
    const out = await api(`/v1/ai/diagnoses/${encodeURIComponent(diag.id)}/draft`, { method: 'POST' });
    d.drafted = { ...(d.drafted || {}), [diag.id]: out.outcome };
    state.ai.approvals = { ...state.ai.approvals, loaded: false };
  } catch (e) {
    toast('Could not draft it', e.message, 'bad');
  } finally {
    d.drafting = false;
    render();
  }
}

async function loadDiagnoses(sessionId) {
  const d = state.ai.diag[sessionId];
  d.loading = true;
  try {
    const out = await api(`/v1/ai/diagnoses?sessionId=${encodeURIComponent(sessionId)}`);
    Object.assign(d, { items: out.diagnoses || [], loaded: true, loading: false });
  } catch {
    Object.assign(d, { items: [], loaded: true, loading: false });
  }
  scheduleRender();
}

async function explainFailure(sessionId) {
  const d = state.ai.diag[sessionId];
  d.busy = true;
  render();
  try {
    const out = await api('/v1/ai/diagnoses', { method: 'POST', body: { sessionId } });
    d.items = [out.diagnosis, ...d.items];
    state.ai.pricing = null; // the budget moved
  } catch (e) {
    toast('Could not explain this failure', e.message, 'bad');
  } finally {
    d.busy = false;
    render();
  }
}

/** Share an AI run: its verdict is the session's result, and `shareDialog` shares results. */
async function shareAiRun(r) {
  try {
    const out = await api(`/v1/sessions/${encodeURIComponent(r.sessionId)}/results`);
    const result = (out.results || []).find((x) => String(x.name || '').startsWith('AI:')) || (out.results || [])[0];
    if (!result) {
      toast('Nothing to share yet', 'This run has not recorded its verdict on the session.', 'bad');
      return;
    }
    shareDialog(result, { ai: true });
  } catch (e) {
    toast('Could not open sharing', e.message, 'bad');
  }
}

async function startAiRun() {
  const d = state.ai.draft;
  if (!d.prompt.trim() || state.ai.busy) return;
  state.ai.busy = true;
  render();
  try {
    const regions = aiRegionsFor(d.platform);
    const region = regions.includes(d.region) ? d.region : regions[0];
    const out = await api('/v1/ai/runs', {
      method: 'POST',
      body: {
        prompt: d.prompt.trim(), profile: d.profile, platform: d.platform,
        ...(region ? { region } : {}), ...(d.appId ? { appId: d.appId } : {}),
      },
    });
    state.ai.draft = { ...state.ai.draft, prompt: '' };
    toast('AI run queued', 'It starts as soon as a device is free. The steps appear as it works.', 'ok');
    watchAiRun(out.aiRun.id, d.prompt);
    state.ai.loaded = false;
    go(`#/ai/${out.aiRun.id}`);
  } catch (e) {
    toast('Could not start the AI run', e.message, 'bad');
    void loadAiReadiness();
  } finally {
    state.ai.busy = false;
    render();
  }
}

async function cancelAiRun(id) {
  try {
    await api(`/v1/ai/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    toast('Stopping', 'The run stops before its next step. The step in progress still finishes.', '');
    await loadAiRun(id);
  } catch (e) {
    toast('Could not stop the run', e.message, 'bad');
  }
}

/**
 * GO / NO-GO FOR STARTING A RUN (ADR-0044) — the server's answer for the platform the form is on.
 *
 * Polled while an AI screen is open, so a button disabled because the provider is limited until 19:23
 * enables itself at 19:23. A failure to ASK is not a no: the page says it could not check, and the
 * doors still apply the same answer server-side, so nothing unsafe gets through on a guess.
 */
async function loadAiReadiness() {
  if (state.ai.readinessLoading) return;
  const d = state.ai.draft;
  const platform = d.platform || 'android';
  const regions = aiRegionsFor(platform);
  const region = regions.includes(d.region) ? d.region : (regions[0] || '');
  state.ai = { ...state.ai, readinessLoading: true };
  let answer;
  try {
    answer = await api(`/v1/ai/readiness?platform=${encodeURIComponent(platform)}${region ? `&region=${encodeURIComponent(region)}` : ''}`);
  } catch (e) {
    answer = { ready: null, blocking: null, message: null, checks: null, failed: e.message };
  }
  // After the await, never `{ ...state.ai, x: await … }` — that was D49.
  const changed = readinessSignature(state.ai.readiness) !== readinessSignature({ ...answer, platform });
  state.ai = { ...state.ai, readiness: { ...answer, platform, at: Date.now() }, readinessLoading: false };
  // Only when the answer MOVED. This runs every five seconds, and a render rebuilds the page under
  // the person typing into it — the same answer twice is not worth their cursor.
  if (changed) scheduleRender();
}

/** What a readiness answer SAYS, without when it was fetched — the thing worth re-rendering for. */
export function readinessSignature(r) {
  if (!r) return '';
  const { at: _at, ...rest } = r;
  return JSON.stringify(rest);
}

/** The readiness answer for the form's platform, or null while there is none to go on. */
function aiReady() {
  const r = state.ai.readiness;
  return r && r.checks && r.platform === (state.ai.draft.platform || 'android') ? r : null;
}

/**
 * What stops `kind` right now, as its check (`{ ok, message, retryAt, action }`), or null for go.
 * A run needs everything; explaining a failure needs the model and the budget, not a device.
 */
function aiBlocked(kind = 'run') {
  const r = aiReady();
  if (!r) return null;
  // A saved test with a route replays it without a model (ADR-0046 phase 2) — and since E4.1 without one
  // configured, paying nothing until a model takes over: only the devices can stop it.
  const order = kind === 'explain' ? ['configured', 'model', 'budget']
    : kind === 'replay' ? ['devices']
    : ['configured', 'model', 'devices', 'budget'];
  const key = order.find((k) => r.checks[k] && !r.checks[k].ok);
  return key ? r.checks[key] : null;
}

/** An ISO instant as the reader's clock — "19:23", or "now" once it has passed. */
function aiClock(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return at.getTime() <= Date.now() ? 'now' : at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * The three things a run needs, each with a dot — and, when one says no, why, until when and where
 * to fix it, above a Start button that stays disabled until it lifts.
 */
function aiReadinessStrip() {
  const r = aiReady();
  if (!r) {
    const failed = state.ai.readiness?.failed;
    return h('p', { class: 'caption mt-sm', text: failed
      ? `Could not check whether a run can start (${failed}). Starting may still work.`
      : 'Checking the model, the devices and the budget…' });
  }
  const item = (label, c, text) => h('span', { class: `ai-check ${c.ok ? 'ok' : 'bad'}`, title: c.detail || c.message },
    h('span', { class: `dot ${c.ok ? 'ok' : 'bad'}`, 'aria-hidden': 'true' }),
    h('span', { class: 'micro', text: label }),
    h('span', { class: 'caption', text }));
  const m = r.checks.model;
  const dv = r.checks.devices;
  const b = r.checks.budget;
  const onFallback = m.ok && m.using && !/^Ready/.test(m.message) && /fallback/i.test(m.message);
  const blocked = aiBlocked();
  return h('div', { class: 'stack tight mt-sm' },
    h('div', { class: 'row wrap ai-checks', role: 'group', 'aria-label': 'Can a run start?' },
      item('Model', m, m.ok ? (onFallback ? 'Using the fallback' : 'Ready') : 'Unavailable'),
      item('Devices', dv, dv.ok ? `${dv.ready} of ${dv.total} free` : 'None available'),
      item('Budget', b, `${aiMoney(Math.max(0, b.budgetInr - b.spentInr))} left`)),
    blocked
      ? h('div', { class: 'inset stack tight ai-gate', role: 'status' },
          h('p', { class: 'ai-stop', text: blocked.message }),
          blocked.retryAt ? h('p', { class: 'caption', text: `It can be tried again at ${aiClock(blocked.retryAt)}. This page checks again by itself.` }) : null,
          blocked.action ? h('span', { class: 'row tight' }, btn(blocked.action.label, 'tiny', () => go(blocked.action.href))) : null)
      : onFallback
        ? h('p', { class: 'caption', text: m.message })
        : null);
}

async function loadAiRuns() {
  if (state.ai.loading) return;
  state.ai = { ...state.ai, loading: true };
  try {
    const out = await api(`/v1/ai/runs?limit=${AI_LIST_LIMIT}`);
    state.ai = { ...state.ai, runs: out.aiRuns || [], loaded: true, loading: false };
  } catch {
    // Loaded-with-nothing, not left unloaded — the Tunnels reason: an unloaded screen re-fetches on
    // every render, so a failing endpoint would become a request loop.
    state.ai = { ...state.ai, runs: [], loaded: true, loading: false };
  }
  scheduleRender();
}

async function loadAiPricing() {
  if (state.ai.pricingLoading) return;
  state.ai = { ...state.ai, pricingLoading: true };
  let pricing;
  try {
    pricing = await api('/v1/ai/pricing');
  } catch {
    pricing = { configured: false, profiles: {}, currency: '' };
  }
  /**
   * SPREAD AFTER THE AWAIT, never beside it. `{ ...state.ai, pricing: await api(…) }` copies
   * `state.ai` BEFORE the request leaves, and writing that copy back erased whatever landed in the
   * meantime. The three loaders run together on arrival, so when prices answered after the run list
   * this restored `loading: true` with no runs — and `loadAiRuns` refuses to start while `loading`
   * is set, so "Recent AI runs" said "Loading…" for good (found on the farm, 2026-09-26: a person
   * started a run and could not find it again). The same write could erase an open run's detail.
   */
  state.ai = { ...state.ai, pricing, pricingLoading: false };
  scheduleRender();
}

async function loadAiRun(id) {
  if (state.ai.detailLoading) return;
  state.ai = { ...state.ai, detailLoading: true };
  try {
    const out = await api(`/v1/ai/runs/${encodeURIComponent(id)}`);
    state.ai = { ...state.ai, detail: { ...out, fetchedAt: Date.now() }, detailLoading: false };
    if (AI_ACTIVE.has(out.aiRun?.status)) watchAiRun(out.aiRun.id, out.aiRun.prompt);
  } catch (e) {
    // NOT a run. This used to fabricate one — "no verdict", "Started by an API key", a Run again that
    // would copy an empty task — for a link that named no run at all (found 2026-09-26).
    state.ai = { ...state.ai, detailLoading: false,
      detail: { aiRun: { id }, missing: e.status === 404 ? 'not_found' : 'error', message: e.message, steps: [] } };
  }
  scheduleRender();
}

function screenAgents() {
  const pending = pairGate();
  const admin = isOrgAdmin();
  const p = state.pair;

  const codeInput = h('input', {
    class: 'field mono tall', type: 'text', placeholder: 'XXXX-XXXX',
    value: p.code, autocomplete: 'off', spellcheck: 'false', maxlength: '20',
    // Straight into state, so the five-second poll cannot swallow half a typed code.
    oninput: (e) => { state.pair.code = e.target.value; },
    onkeydown: (e) => { if (e.key === 'Enter' && !p.busy) inspectCode(); },
  });

  const enterCode = card('Pair a machine', {},
    h('p', { class: 'caption' },
      'Run the MFARM agent on the machine your phone is plugged into. It opens a window showing a '
      + 'code — type it here.'),
    h('div', { class: 'row tight mt-md' },
      codeInput,
      btn(p.busy ? 'Checking…' : 'Find machine', 'primary', () => inspectCode(), { disabled: p.busy || !admin })),
    p.error ? h('p', { class: 'error-text mt-sm', text: p.error }) : null,
    admin ? null : h('p', { class: 'caption mt-sm', text: 'Only an owner or admin can pair a machine.' }),
  );

  // What the agent said about itself. Self-reported and labelled as such — it is a description for
  // a person to recognise, never an identifier the farm relies on.
  const confirm = p.machine ? card('Is this your machine?', { class: 'highlight' },
    h('p', { class: 'caption' },
      'This is what the machine says about itself. If you do not recognise it, do not approve it — '
      + 'a code you were sent by someone else would look exactly like this.'),
    h('dl', { class: 'facts mt-md' },
      h('dt', { text: 'Hostname' }), h('dd', { class: 'mono', text: p.machine.hostname || 'unnamed' }),
      h('dt', { text: 'Platform' }), h('dd', { class: 'mono', text: p.machine.platform || 'unknown' }),
      h('dt', { text: 'Agent' }), h('dd', { class: 'mono', text: p.machine.agentVersion || 'unknown' }),
      h('dt', { text: 'Asked to pair' }), h('dd', { text: when(p.machine.requestedAt) }),
    ),
    h('div', { class: 'row tight mt-lg' },
      btn(p.busy ? 'Pairing…' : 'Yes, pair this machine', 'primary', () => approveCode(), { disabled: p.busy }),
      btn('Cancel', 'ghost', () => { state.pair.machine = null; state.pair.error = null; render(); }),
    ),
  ) : null;

  const paired = card('Machines paired here', {},
    pending || (p.enrollments.length
      ? h('div', { class: 'stack' }, p.enrollments.map((e) => h('div', { class: 'inset row between' },
          h('div', { class: 'stack tight' },
            h('span', { class: 'row tight' },
              h('span', { class: 'secondary', text: e.label || 'unnamed machine' }),
              e.revokedAt ? h('span', { class: 'pill', text: 'revoked' })
                : e.usedAt ? h('span', { class: 'pill', text: 'in use' })
                  : h('span', { class: 'pill', text: 'not yet used' })),
            h('p', { class: 'caption', text: e.usedAt ? `paired ${when(e.usedAt)}` : `created ${when(e.createdAt)}` }),
          ),
          h('span', { class: 'mono caption', text: `${e.prefix}…` }),
        )))
      : empty('No machines paired yet.',
          'Run the agent on a laptop with a phone on it, and the code it shows goes in the box above.')));

  return [
    pageHead([{ label: 'Organisation' }], 'Agents',
      'Machines that put devices into this farm'),
    h('div', { class: 'split' },
      h('div', { class: 'content' }, enterCode, confirm, paired),
      h('div', { class: 'rail' },
        card('How pairing works', {},
          h('p', { class: 'caption' },
            'The agent asks this farm for a code and shows it. You type it here, and because you '
            + 'are signed in, the machine joins THIS organisation — the code itself carries no '
            + 'identity, only proof that somebody is standing in front of that machine.'),
          h('p', { class: 'caption mt-sm' },
            'Codes last ten minutes. If one lapses the agent shows a new one automatically, so the '
            + 'window always has a code that currently works.'),
          h('p', { class: 'caption mt-sm' },
            'Pairing happens once per machine. Afterwards it holds its own credential and rejoins '
            + 'on its own after a restart.'),
        ),
      ),
    ),
  ];
}

async function inspectCode() {
  const code = state.pair.code.trim();
  /**
   * AN EMPTY FIELD GETS AN ANSWER, not silence.
   *
   * This returned early and said nothing: a person clicked Find machine with nothing typed and the
   * console did not move, error, or hint. Found by clicking every control on every screen — no test
   * covers "what happens when you press the button before filling the field", and it is the first
   * thing a person actually does.
   */
  if (!code) {
    state.pair.error = 'Type the code the agent window is showing, then press Find machine.';
    render();
    return;
  }
  state.pair.busy = true;
  state.pair.error = null;
  state.pair.machine = null;
  render();
  try {
    const { pairing } = await api('/v1/pair/inspect', { method: 'POST', body: { userCode: code } });
    state.pair.machine = pairing;
    if (pairing.approved) {
      state.pair.machine = null;
      state.pair.error = 'That code has already been approved — the agent should have paired. Check its window.';
    }
  } catch (e) {
    state.pair.error = e.message;
  } finally {
    state.pair.busy = false;
    render();
  }
}

async function approveCode() {
  state.pair.busy = true;
  state.pair.error = null;
  render();
  try {
    const { pairing } = await api('/v1/pair/approve', { method: 'POST', body: { userCode: state.pair.code.trim() } });
    state.pair.machine = null;
    state.pair.code = '';
    await refreshPairings();
    toast('Paired', `${pairing.hostname || 'That machine'} is joining the farm — its window should say so.`);
  } catch (e) {
    state.pair.error = e.message;
  } finally {
    state.pair.busy = false;
    render();
  }
}

/**
 * Which machines were paired, from the enrollment list this already had.
 *
 * Reusing `agent_enrollments` rather than adding a listing over `agent_pairings`: the enrollment IS
 * the durable record of a machine having joined, and pairings are a ten-minute holding area whose
 * rows mean nothing to a person once they are collected.
 */
async function refreshPairings() {
  const { enrollments } = await api('/v1/account/agent-enrollments');
  state.pair.enrollments = enrollments || [];
  state.pair.loaded = true;
}

function screenTeam() {
  const pending = orgGate();
  const admin = isOrgAdmin();

  return [
    pageHead([{ label: 'Organisation' }], 'Team',
      `${state.org.members.length} ${state.org.members.length === 1 ? 'person' : 'people'} can sign in`,
      admin ? btn('Add someone', 'primary', () => addMemberDialog()) : null),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        card('People', {},
          pending || (state.org.members.length
            ? h('div', { class: 'stack' }, state.org.members.map((m) => h('div', { class: 'inset row between' },
                h('div', { class: 'stack tight' },
                  h('span', { class: 'row tight' },
                    h('span', { class: 'secondary', text: m.email }),
                    roleBadge(m.role),
                    m.mfa ? h('span', { class: 'pill', title: 'Two-step sign-in is on', text: '2-step' }) : null,
                    m.email === state.me?.user?.email ? h('span', { class: 'caption', text: '(you)' }) : null),
                  h('p', { class: 'caption', text: m.lastSeenAt ? `last signed in ${when(m.lastSeenAt)}` : 'has never signed in' }),
                ),
                admin && m.email !== state.me?.user?.email
                  ? h('div', { class: 'row tight' },
                      btn('Reset password', 'tiny ghost', () => addMemberDialog(m)),
                      m.mfa ? btn('Turn off 2-step', 'tiny ghost', () => resetMemberMfa(m)) : null,
                      btn('Remove', 'tiny danger', () => removeMember(m)))
                  : null,
              )))
            : empty('Nobody else yet.', 'Add a teammate so they can run suites without SSH to the box.'))),
      ),
      h('div', { class: 'rail' },
        card('How access works', {},
          h('p', { class: 'caption' },
            'There is no email on this farm, so adding someone does not send an invite. You choose '
            + 'their password here and it is shown once — pass it on yourself, and they can change '
            + 'it by having an admin reset it.'),
          h('p', { class: 'caption mt-sm' },
            'Removing someone ends their browser sessions immediately. It does not revoke API keys, '
            + 'which belong to the organisation rather than to a person — revoke those in ',
            h('button', { class: 'link', type: 'button', text: 'Settings', onclick: () => go('#/settings') }),
            '.'),
        ),
      ),
    ),
  ];
}

/* ------------------------------------------------------------------ security audit log (ADR-0072) */

/** What each kind of event is called on the page: a sentence fragment, read after the actor. */
const AUDIT_WORDS = {
  'auth.signin': 'signed in',
  'auth.signout': 'signed out',
  'member.added': 'added',
  'member.removed': 'removed',
  'member.role_changed': 'changed the role of',
  'member.password_reset': 'reset the password of',
  'apikey.created': 'created API key',
  'apikey.revoked': 'revoked API key',
  'mfa.enrolled': 'turned on two-step sign-in',
  'mfa.disabled': 'turned off two-step sign-in',
  'mfa.recovery_used': 'signed in with a recovery code',
  'org.setting_changed': 'changed the setting',
  'session.released_other': 'released a session opened by',
  'password.reset_requested': 'asked for a password reset',
  'password.reset': 'reset their password by email',
  'account.signed_up': 'signed up',
  'account.email_verified': 'verified their email',
};

/** The areas the filter offers, each a prefix the API understands. */
const AUDIT_AREAS = [
  ['', 'Everything'], ['auth', 'Sign-ins'], ['member', 'Members'], ['apikey', 'API keys'],
  ['mfa', 'Two-step sign-in'], ['org', 'Settings'], ['session', 'Sessions'],
];

export async function loadAudit(more = false) {
  const a = state.audit;
  if (a.loading) return;
  a.loading = true;
  try {
    const q = new URLSearchParams({ limit: '50' });
    if (a.kind) q.set('kind', a.kind);
    if (more && a.nextBefore) q.set('before', a.nextBefore);
    const out = await api(`/v1/account/audit?${q}`);
    a.events = more ? [...a.events, ...(out.events || [])] : (out.events || []);
    a.nextBefore = out.nextBefore || null;
    a.failed = null;
  } catch (e) {
    a.failed = e.message;
  } finally {
    a.loaded = true;
    a.loading = false;
  }
}

/** One event, said as a sentence: who, did what, to whom, and from where. */
function auditLine(e) {
  const who = e.actor.email || (e.actor.key ? `API key ${e.actor.key}` : e.kind === 'auth.signin' ? 'Someone' : 'The farm');
  const refused = e.outcome === 'refused';
  const verb = refused && e.kind === 'auth.signin' ? 'failed to sign in as' : (AUDIT_WORDS[e.kind] || e.kind);
  const whom = e.target.email || (e.kind === 'session.released_other' && !e.target.email ? 'an API key' : null);
  const what = e.target.other && e.kind !== 'session.released_other' ? e.target.other : null;
  const extra = e.kind === 'member.role_changed' && e.detail?.from
    ? ` (${e.detail.from} → ${e.detail.to})`
    : e.kind === 'apikey.created' && e.detail?.label ? ` “${e.detail.label}”` : '';
  const sentence = refused && e.kind === 'auth.signin'
    ? `Someone ${verb} ${e.target.email || 'an unknown address'}`
    : [who, verb, whom, what].filter(Boolean).join(' ') + extra;
  return h('div', { class: 'inset row between' },
    h('div', { class: 'stack tight' },
      h('span', { class: 'row tight' },
        refused ? h('span', { class: 'pill bad', text: 'refused' }) : null,
        h('span', { class: 'secondary', text: sentence })),
      h('p', { class: 'caption mono', text: [e.ip, e.userAgent].filter(Boolean).join(' · ') || 'no address recorded' }),
    ),
    h('span', { class: 'caption', title: e.occurredAt, text: when(e.occurredAt) }),
  );
}

function screenAudit() {
  const a = state.audit;
  if (!isOrgAdmin()) {
    return [
      pageHead([{ label: 'Organisation' }], 'Audit log', ''),
      card('Audit log', {}, empty('Only an owner or admin can read the audit log.',
        'It records who signed in, who changed whose access, and which keys were made or revoked.')),
    ];
  }
  if (!a.loaded) void loadAudit().then(render);
  const filter = h('select', {
    class: 'field', 'aria-label': 'Show',
    onchange: (ev) => { a.kind = ev.target.value; a.loaded = false; a.events = []; render(); },
  }, AUDIT_AREAS.map(([v, label]) => h('option', { value: v, selected: a.kind === v, text: label })));
  const csv = `/v1/account/audit?format=csv${a.kind ? `&kind=${encodeURIComponent(a.kind)}` : ''}`;

  return [
    pageHead([{ label: 'Organisation' }], 'Audit log',
      'Sign-ins, access changes, keys and settings, newest first',
      h('a', { class: 'btn ghost', href: csv, download: '', text: 'Export CSV' })),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        card('Events', {},
          h('div', { class: 'row tight' }, h('span', { class: 'micro', text: 'Show' }), filter),
          !a.loaded
            ? h('p', { class: 'empty' }, h('strong', { text: 'Loading…' }))
            : a.failed
              ? empty('Could not load the audit log.', a.failed)
              : a.events.length
                ? h('div', { class: 'stack mt-md' }, a.events.map(auditLine))
                : empty('Nothing recorded yet.', 'Events appear here from the moment this log was switched on; nothing before it was kept.'),
          a.nextBefore
            ? h('p', { class: 'row mt-md' }, btn(a.loading ? 'Loading…' : 'Older events', 'ghost',
                () => void loadAudit(true).then(render)))
            : null,
        ),
      ),
      h('div', { class: 'rail' },
        card('What this records', {},
          h('p', { class: 'caption' },
            'Every sign-in that worked or did not, sign-outs, people added, removed, re-roled or reset, '
            + 'API keys made and revoked, two-step sign-in turned on or off, organisation settings changed, '
            + 'and a session released by somebody other than the person or key that opened it.'),
          h('p', { class: 'caption mt-sm' },
            'Each line keeps who did it, to whom, the address and browser it came from, and when. Nobody can '
            + 'edit or delete a line. Lines older than this farm\'s retention (400 days unless the operator '
            + 'changed it) are removed.'),
        ),
      ),
    ),
  ];
}

/**
 * A QR CODE, for the otpauth URI two-step sign-in is set up with (ADR-0073). Byte mode, error
 * correction level M, versions 1 to 10 (up to 213 bytes): enough for any URI this farm writes.
 * Returns a square boolean matrix, true = dark.
 *
 * Written here rather than loaded: the secret it encodes must not leave the page for a QR service,
 * and a library would be a dependency for one image. Checked module-for-module against a reference
 * encoder (python `qrcode`) for every version and mask, and read back by OpenCV's decoder.
 */
export function qrMatrix(text) {
  const data = [...new TextEncoder().encode(text)];
  const DATA_CW = [0, 16, 28, 44, 64, 86, 108, 124, 154, 182, 216];
  const EC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  let ver = 0;
  for (let v = 1; v <= 10; v++) {
    const bits = 4 + (v < 10 ? 8 : 16) + data.length * 8;
    if (Math.ceil(bits / 8) <= DATA_CW[v]) { ver = v; break; }
  }
  if (!ver) throw new Error('too long for a QR code here');
  const size = ver * 4 + 17;

  // ---- the bit stream: mode, count, bytes, terminator, padding
  const bits = [];
  const put = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4);
  put(data.length, ver < 10 ? 8 : 16);
  for (const b of data) put(b, 8);
  const cap = DATA_CW[ver] * 8;
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  for (let pad = 0xEC; bits.length < cap; pad ^= 0xEC ^ 0x11) put(pad, 8);
  const cw = [];
  for (let i = 0; i < bits.length; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(''), 2));

  // ---- Reed-Solomon over GF(256), x^8+x^4+x^3+x^2+1
  const EXP = new Array(512), LOG = new Array(256);
  for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11D; }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
  const ecLen = EC_PER_BLOCK[ver];
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= mul(gen[j], EXP[i]); }
    gen = next;
  }
  const ecOf = (block) => {
    const rem = new Array(ecLen).fill(0);
    for (const b of block) {
      const f = b ^ rem.shift();
      rem.push(0);
      for (let j = 0; j < ecLen; j++) rem[j] ^= mul(gen[j + 1], f);
    }
    return rem;
  };
  // Blocks: short ones first, long ones (one more data codeword) after.
  const nb = BLOCKS[ver];
  const shortLen = Math.floor(DATA_CW[ver] / nb);
  const longCount = DATA_CW[ver] % nb;
  const blocks = [];
  for (let i = 0, k = 0; i < nb; i++) {
    const len = shortLen + (i >= nb - longCount ? 1 : 0);
    blocks.push(cw.slice(k, k + len));
    k += len;
  }
  const ecs = blocks.map(ecOf);
  const out = [];
  for (let i = 0; i <= shortLen; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const e of ecs) out.push(e[i]);

  // ---- function patterns
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => { m[y][x] = dark; fn[y][x] = true; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  if (ver > 1) {
    const pos = [null, null, [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
      [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]][ver];
    for (const ay of pos) for (const ax of pos) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  const drawFormat = (mask) => {
    const data5 = (0 << 3) | mask;              // level M is 00
    let rem = data5;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const f = ((data5 << 10) | rem) ^ 0x5412;
    const bit = (i) => ((f >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);                     // the dark module
  };
  drawFormat(0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    const v = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const b = ((v >>> i) & 1) === 1;
      const a = size - 11 + (i % 3), c = Math.floor(i / 3);
      set(a, c, b); set(c, a, b);
    }
  }

  // ---- data, in the zigzag
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!fn[y][x] && k < out.length * 8) {
          m[y][x] = ((out[k >>> 3] >>> (7 - (k & 7))) & 1) === 1;
          k++;
        }
      }
    }
  }

  // ---- mask: try all eight, keep the lowest penalty
  const MASKS = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  const apply = (mask) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && MASKS[mask](x, y)) m[y][x] = !m[y][x];
  };
  const penalty = () => {
    let p = 0;
    const line = (get) => {
      for (let a = 0; a < size; a++) {
        let run = 1;
        for (let b = 1; b <= size; b++) {
          if (b < size && get(a, b) === get(a, b - 1)) run++;
          else { if (run >= 5) p += run - 2; run = 1; }
        }
        for (let b = 0; b + 10 < size + 0; b++) {
          const s = Array.from({ length: 11 }, (_, i) => (get(a, b + i) ? 1 : 0)).join('');
          if (s === '10111010000' || s === '00001011101') p += 40;
        }
      }
    };
    line((a, b) => m[a][b]);
    line((a, b) => m[b][a]);
    for (let y = 0; y + 1 < size; y++) for (let x = 0; x + 1 < size; x++) {
      const c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) p += 3;
    }
    let dark = 0;
    for (const row of m) for (const c of row) if (c) dark++;
    p += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
    return p;
  };
  let best = 0, bestP = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    apply(mask); drawFormat(mask);
    const p = penalty();
    if (p < bestP) { bestP = p; best = mask; }
    apply(mask);
  }
  apply(best); drawFormat(best);
  return m;
}

/** The QR code as an <img>: an SVG data URI, which the CSP's `img-src data:` allows. */
export function qrImage(text, px = 200) {
  const m = qrMatrix(text);
  const n = m.length + 8;
  let path = '';
  m.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x + 4} ${y + 4}h1v1h-1z`; }));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges">`
    + `<rect width="${n}" height="${n}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
  return h('img', { class: 'qr', src: `data:image/svg+xml;base64,${btoa(svg)}`, width: String(px), height: String(px),
    alt: 'QR code for your authenticator app' });
}

/* ------------------------------------------------------------------ two-step sign-in (ADR-0073) */

const codeInput = (id) => h('input', {
  class: 'field mono', id, type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code',
  maxlength: '11', placeholder: '123456', spellcheck: 'false',
});

/** The ten recovery codes, shown once, with a way to copy them. */
function recoveryCodesDialog(codes, title = 'Save your recovery codes') {
  confirmDialog({
    title,
    lead: 'Each one signs you in once if you lose your phone. They are not shown again: copy them '
      + 'somewhere safe that is not this phone.',
    removesLabel: 'Your codes',
    removes: codes,
    confirm: 'Copy and close',
    confirmClass: 'primary',
    onConfirm: async () => {
      try { await navigator.clipboard.writeText(codes.join('\n')); toast('Copied', 'Your recovery codes are on the clipboard.'); }
      catch { toast('Could not copy', 'Select the codes and copy them yourself.', 'bad'); throw new Error('Copy them before closing.'); }
      closeOverlays();
    },
  });
}

/** Turn it on: QR and secret, then a code from the app, then the recovery codes. */
export async function mfaSetupDialog(after) {
  let out;
  try { out = await api('/v1/account/mfa/enroll', { method: 'POST' }); }
  catch (e) { toast('Could not start', e.message, 'bad'); return; }
  const code = codeInput('mfa-setup-code');
  formDialog({
    title: 'Turn on two-step sign-in',
    lead: 'Scan this with an authenticator app (Google Authenticator, 1Password, Authy…), then type the '
      + 'six-digit code it shows. On a phone, open the link instead.',
    fields: [
      h('div', { class: 'row center' }, qrImage(out.otpauthUri)),
      h('p', { class: 'caption' }, 'Or enter this key by hand: ',
        h('span', { class: 'mono selectable', text: out.secret.replace(/(.{4})/g, '$1 ').trim() })),
      h('p', { class: 'caption' }, h('a', { class: 'link', href: out.otpauthUri, text: 'Open in an authenticator on this device' })),
      h('label', { class: 'stack tight' }, h('span', { class: 'micro', text: 'Code from the app' }), code),
    ],
    submit: 'Turn on',
    onSubmit: async () => {
      const done = await api('/v1/account/mfa/confirm', { method: 'POST', body: { code: code.value.trim() } });
      closeOverlays();
      state.me = await api('/v1/auth/me');
      recoveryCodesDialog(done.recoveryCodes);
      if (after) await after();
      render();
    },
  });
}

function mfaCodeDialog({ title, lead, submit, path, allowRecovery, onDone }) {
  const code = codeInput('mfa-code-field');
  formDialog({
    title, lead,
    fields: [h('label', { class: 'stack tight' },
      h('span', { class: 'micro', text: allowRecovery ? 'Code from the app, or a recovery code' : 'Code from the app' }), code)],
    submit,
    onSubmit: async () => {
      const v = code.value.trim();
      const body = /^\d{6}$/.test(v.replace(/\s/g, '')) || !allowRecovery ? { code: v } : { recoveryCode: v };
      const out = await api(path, { method: 'POST', body });
      closeOverlays();
      await onDone(out);
      render();
    },
  });
}

/** Settings → Two-step sign-in, for the person; and the org's switch, for an owner or admin. */
function mfaCard(admin) {
  const m = state.me?.mfa || {};
  const req = state.org.requireMfa;
  return card('Two-step sign-in', {},
    h('p', { class: 'caption' }, m.enabled
      ? `On since ${when(m.enabledAt)}. Signing in asks for a code from your authenticator app. ${m.recoveryCodesLeft} recovery code${m.recoveryCodesLeft === 1 ? '' : 's'} left.`
      : 'Off. Signing in needs only your password. Turn it on so a leaked password is not enough.'),
    h('div', { class: 'row tight mt-sm' },
      m.enabled
        ? [
            btn('New recovery codes', 'tiny ghost', () => mfaCodeDialog({
              title: 'New recovery codes', lead: 'Your old codes stop working.', submit: 'Make new codes',
              path: '/v1/account/mfa/recovery-codes', allowRecovery: false,
              onDone: async (out) => { state.me = await api('/v1/auth/me'); recoveryCodesDialog(out.recoveryCodes, 'Your new recovery codes'); },
            })),
            btn('Turn off', 'tiny danger', () => mfaCodeDialog({
              title: 'Turn off two-step sign-in?', lead: 'Your password alone will sign you in again.', submit: 'Turn off',
              path: '/v1/account/mfa/disable', allowRecovery: true,
              onDone: async () => { state.me = await api('/v1/auth/me'); toast('Turned off', 'Two-step sign-in is off.'); },
            })),
          ]
        : btn('Turn on', 'tiny primary', () => void mfaSetupDialog()),
    ),
    admin ? h('div', { class: 'inset mt-md stack tight' },
      h('span', { class: 'row tight' },
        h('span', { class: 'secondary', text: 'Require it for everyone in this organisation' }),
        h('span', { class: `pill ${req ? 'accent' : ''}`.trim(), text: req ? 'required' : 'optional' })),
      h('p', { class: 'caption', text: 'A member without it can sign in and do nothing else until they turn it on.' }),
      h('p', { class: 'row tight' }, btn(req ? 'Stop requiring it' : 'Require it', 'tiny ghost', async () => {
        try {
          const out = await api('/v1/account/security', { method: 'PATCH', body: { requireMfa: !req } });
          state.org.requireMfa = out.requireMfa;
          toast('Saved', out.requireMfa ? 'Everyone must use two-step sign-in.' : 'Two-step sign-in is optional.');
        } catch (e) { toast('Could not change it', e.message, 'bad'); }
        render();
      })),
    ) : null,
  );
}

/**
 * THE ONLY SCREEN for a person whose org requires two-step sign-in and who has not turned it on: the
 * API refuses them everything else (`mfa_enrollment_required`), so every other page would be a wall
 * of refusals.
 */
export function screenMfaRequired() {
  return [
    pageHead([{ label: 'Your account' }], 'Turn on two-step sign-in', `${state.me?.org?.name || 'Your organisation'} requires it`),
    card('Before anything else', {},
      h('p', { class: 'caption' }, 'Your organisation asks everyone to sign in with a code from an authenticator app as well as '
        + 'their password. It takes a minute, and then the console opens as usual.'),
      h('p', { class: 'row tight mt-md' },
        btn('Set it up', 'primary', () => void mfaSetupDialog(async () => { await boot(); })),
        btn('Sign out', 'ghost', () => $('signout').click())),
    ),
  ];
}

/**
 * APPEARANCE — the one setting in this console that is purely the reader's.
 *
 * IN SETTINGS AND NOT IN THE HEADER. A theme switch in the top bar is one mis-click away at all
 * times and is pressed by accident far more often than on purpose; this is a preference somebody
 * sets once. The three-way choice is explained rather than implied, because "System" is the only
 * option whose behaviour is not obvious from its name.
 *
 * DENSITY AND MOTION ARE HERE TOO, and they were already real: `data-density` and `data-liveness`
 * have driven the token scales since stage 1 and nothing in the console could set either. A setting
 * the design specifies, the CSS implements, and no control reaches is indistinguishable from one
 * that does not exist.
 */
function appearanceCard() {
  const pick = (label, value, current, onpick, why) => h('button', {
    class: `btn tiny${value === current ? ' primary' : ' ghost'}`,
    type: 'button',
    // The choice in force, said in words to assistive tech, not only in colour (#364).
    'aria-pressed': String(value === current),
    title: why || label,
    onclick: () => onpick(value),
  }, label);

  const theme = themeChoice();
  const density = root.dataset.density || 'comfortable';
  const liveness = root.dataset.liveness || 'calm';

  const setAttr = (name, key, value) => {
    root.dataset[name] = value;
    try { localStorage.setItem(key, value); } catch { /* private mode */ }
    render();
  };

  return card('Appearance', {},
    h('p', { class: 'micro', text: 'Theme' }),
    h('div', { class: 'row tight mt-xs' },
      pick('System', 'system', theme, setTheme, 'Follow the operating system, and keep following it when it changes'),
      pick('Dark', 'dark', theme, setTheme),
      pick('Light', 'light', theme, setTheme)),
    h('p', { class: 'caption mt-xs', text: theme === 'system'
      ? 'Following this device. It changes when your system does, including while this page is open.'
      : `Always ${theme}, whatever the system is set to.` }),

    h('p', { class: 'micro mt-lg', text: 'Density' }),
    h('div', { class: 'row tight mt-xs' },
      // `airy`, not `dense` — the three modes in `design-tokens.css` are comfortable/compact/airy,
      // and a fourth name here would be a button that sets an attribute no rule matches. A control
      // that silently does nothing is worse than an absent one.
      pick('Compact', 'compact', density, (v) => setAttr('density', 'mf-density', v)),
      pick('Comfortable', 'comfortable', density, (v) => setAttr('density', 'mf-density', v)),
      pick('Airy', 'airy', density, (v) => setAttr('density', 'mf-density', v))),
    // The constraint is what makes density safe to offer at all, so it is stated rather than left
    // for somebody to discover: the three modes scale padding and gap, never type size.
    h('p', { class: 'caption mt-xs', text: 'Padding and spacing only — text never gets smaller.' }),

    h('p', { class: 'micro mt-lg', text: 'Motion' }),
    h('div', { class: 'row tight mt-xs' },
      pick('Calm', 'calm', liveness, (v) => setAttr('liveness', 'mf-liveness', v)),
      pick('Still', 'still', liveness, (v) => setAttr('liveness', 'mf-liveness', v))),
    h('p', { class: 'caption mt-xs', text:
      'Nothing here is conveyed by motion alone, so Still loses no information \u2014 a step that '
      + 'was pulsing still says what it is waiting for in words. Your system\u2019s '
      + '“reduce motion” setting already does this on its own.' }),
  );
}

/**
 * The `mfarm:` capabilities the hub understands, each said in one line.
 *
 * A LIST THAT LIVES IN TWO PLACES IS A LIST THAT DRIFTS, so `console-screens.test.ts` imports
 * `MFARM_KEYS` from the hub's own parser and asserts this table names the same set. Both directions
 * are failures worth catching: a capability the server gained and this table did not is a feature
 * nobody is told about, and one the server dropped and this table kept is worse — an instruction
 * the console documents and the hub now refuses.
 */
export const HUB_CAPABILITIES = [
  ['region', 'Which pool to allocate from. Required, unless the URL already names a session.'],
  ['deviceClass', 'Which KIND of device, by the class id on the Fleet page — not a device, the allocator still picks. Omit it to take anything that can run WebDriver.'],
  ['tier', 'cuttlefish, avd, container, simulator or physical.'],
  ['appId', 'A build from your app library, installed before the session opens: a uuid, com.example.app@1.4.2, or @latest. Never alongside appium:app — the hub refuses the pair rather than guessing.'],
  ['name', 'What this test is called. Set at creation, so a run is readable while it is still running.'],
  ['runId', 'The id CI already has. Twenty tests become one run instead of twenty unrelated leases.'],
  ['runName', 'What the suite calls the run, as opposed to what CI calls it. The first session of a run sets it.'],
  ['queueTimeoutSeconds', 'How long to wait for a free device. 0 fails immediately, and 0 is the default.'],
  ['ttlMinutes', 'How long the lease lasts. A lease, not an idle timer.'],
  ['tunnel', 'The name of one of your tunnels, so the app under test can reach a host on your own network.'],
  ['deviceSettings', 'Set the phone up as a persona before the session: { fontScale, theme, highContrast, locale, screen }. The language is the app\u2019s, so it needs appId. Only on devices whose reset is proven to undo it.'],
  ['sessionId', 'Drive a session you allocated yourself rather than allocating another. `mfarm run` sets this for you.'],
];

const SNIPPET_LANGS = [['wdio', 'WebdriverIO'], ['python', 'Python'], ['java', 'Java']];

/**
 * The region the snippet should ask for, READ OFF THIS FLEET rather than hardcoded.
 *
 * `lab` is this farm's region and would be a lie on anybody else's. The devices in `state.devices`
 * are the ones this org can actually be allocated, so the commonest region among them is the one a
 * first session has a chance of getting. With no devices there is nothing to read, and the
 * placeholder says so rather than naming a pool that may not exist — a snippet that fails with
 * "no capacity in eu-west" teaches the reader something false about the farm.
 */
function snippetRegion() {
  const counts = new Map();
  for (const d of state.devices) if (d.region) counts.set(d.region, (counts.get(d.region) || 0) + 1);
  if (!counts.size) return 'your-region';
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

/**
 * A copy-and-run connection, in the client the reader already has.
 *
 * EVERY ONE OF THESE IS LIFTED FROM A SUITE THAT RAN, not composed here: `examples/medishop-suite`
 * (WebdriverIO), `examples/python-pytest` and `examples/java-testng`. That matters most for the
 * credential, which is the one line each of them had to get wrong first — see the note each snippet
 * carries. A snippet on a Settings page is read as a promise that this works.
 *
 * The origin and the region come from THIS farm, which is the only thing the console can say that a
 * README cannot.
 */
function hubSnippet(lang, { origin, region }) {
  const u = new URL(origin);
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');

  if (lang === 'python') {
    return [
      'import base64, os, time',
      'from appium import webdriver',
      'from appium.options.android import UiAutomator2Options',
      'from appium.webdriver.appium_connection import AppiumConnection',
      '',
      'KEY = os.environ["MFARM_API_KEY"]',
      '',
      '',
      'class Auth(AppiumConnection):',
      '    # The key as a header, NOT as userinfo in the URL. Several HTTP stacks',
      '    # quietly drop https://key@host/... and the farm then answers "Missing or',
      '    # invalid credentials" for a request that looked correct.',
      '    def get_remote_connection_headers(self, parsed_url, keep_alive=True):',
      '        headers = super().get_remote_connection_headers(parsed_url, keep_alive)',
      '        headers["Authorization"] = "Basic " + base64.b64encode(f"{KEY}:".encode()).decode()',
      '        return headers',
      '',
      '',
      'opts = UiAutomator2Options()',
      'opts.set_capability("platformName", "Android")',
      'opts.set_capability("appium:automationName", "UiAutomator2")',
      `opts.set_capability("mfarm:region", "${region}")`,
      'opts.set_capability("mfarm:appId", "com.example.app@latest")',
      '# CI\u2019s own id in CI, your own run on a laptop. This is what makes twenty',
      '# sessions one row on the Runs screen instead of twenty.',
      'opts.set_capability("mfarm:runId",',
      '                    os.environ.get("GITHUB_RUN_ID") or f"local-{int(time.time())}")',
      'opts.set_capability("mfarm:name", "checkout applies a promo")',
      '',
      'driver = webdriver.Remote(',
      `    command_executor=Auth("${origin}/wd/hub"),`,
      '    options=opts,',
      ')',
      'try:',
      '    ...  # your test',
      'finally:',
      '    # MFARM cannot see an assertion. Before quit(), or the run says "Not reported".',
      '    driver.execute_script("mfarm-status=passed")',
      '    driver.quit()',
    ].join('\n');
  }

  if (lang === 'java') {
    return [
      'import io.appium.java_client.android.AndroidDriver;',
      'import io.appium.java_client.android.options.UiAutomator2Options;',
      'import java.net.URI;',
      '',
      '// Appium’s Java client turns the URL’s userinfo into the Authorization header,',
      '// so the key can live in the URL here. From the environment, never from a',
      '// committed properties file.',
      `URI hub = URI.create("${origin}");`,
      'URI url = URI.create(hub.getScheme() + "://" + System.getenv("MFARM_API_KEY")',
      '    + "@" + hub.getAuthority() + "/wd/hub");',
      '',
      'UiAutomator2Options options = new UiAutomator2Options();',
      'options.setPlatformName("Android");',
      'options.setAutomationName("UiAutomator2");',
      `options.setCapability("mfarm:region", "${region}");`,
      'options.setCapability("mfarm:appId", "com.example.app@latest");',
      '// CI\u2019s own id in CI, your own run on a laptop. This is what makes',
      '// twenty sessions one row on the Runs screen instead of twenty.',
      'options.setCapability("mfarm:runId", System.getenv().getOrDefault(',
      '    "GITHUB_RUN_ID", "local-" + System.currentTimeMillis()));',
      '// Your scenario or test method — scenario.getName() under Cucumber.',
      'options.setCapability("mfarm:name", "checkout applies a promo");',
      '',
      'AndroidDriver driver = new AndroidDriver(url.toURL(), options);',
      'try {',
      '    // your test',
      '} finally {',
      '    // MFARM cannot see an assertion. Before quit(), or the run says "Not reported".',
      '    driver.executeScript("mfarm-status=passed");',
      '    driver.quit();',
      '}',
    ].join('\n');
  }

  return [
    "import { remote } from 'webdriverio';",
    '',
    '// The credential as an explicit header. WebdriverIO’s `user` and `key` only',
    '// become an Authorization header for hostnames it recognises as cloud',
    '// providers — against your own hub they are dropped in silence.',
    'const auth = Buffer.from(`${process.env.MFARM_API_KEY}:`).toString(\'base64\');',
    '',
    'const driver = await remote({',
    `  protocol: '${u.protocol.replace(':', '')}',`,
    `  hostname: '${u.hostname}',`,
    `  port: ${port},`,
    "  path: '/wd/hub',",
    '  headers: { authorization: `Basic ${auth}` },',
    '  capabilities: {',
    "    platformName: 'Android',",
    "    'appium:automationName': 'UiAutomator2',",
    `    'mfarm:region': '${region}',`,
    "    'mfarm:appId': 'com.example.app@latest',",
    '    // CI\u2019s own id in CI, your own run on a laptop. This is what makes',
    '    // twenty sessions one row on the Runs screen instead of twenty.',
    "    'mfarm:runId': process.env.GITHUB_RUN_ID ?? `local-${Date.now()}`,",
    "    'mfarm:name': 'checkout applies a promo',",
    '  },',
    '});',
    '',
    'try {',
    '  // your test',
    '} finally {',
    '  // MFARM cannot see an assertion. Before deleteSession(), or the run says',
    '  // "Not reported" rather than passed.',
    "  await driver.executeScript('mfarm-status=passed', []);",
    '  await driver.deleteSession();',
    '}',
  ].join('\n');
}

/**
 * A snippet block, with the comment lines kept legible.
 *
 * The comments are the half worth reading here — each one is a trap somebody already fell into —
 * so they are toned rather than greyed away, which is what a syntax theme would do to them. One
 * class applied per line; there is no tokeniser in this console and there is no reason to grow one
 * for three fixed strings.
 */
function snippetBlock(code) {
  const pre = h('pre', { class: 'snippet' });
  for (const line of code.split('\n')) {
    pre.append(h('span', { class: /^\s*(\/\/|#)/.test(line) ? 'cmt' : null, text: `${line}\n` }));
  }
  return pre;
}

/**
 * Connect your suite — the card a new API key is useless without.
 *
 * WHAT WAS MISSING WAS NEVER THE HUB URL. Settings already printed `/wd/hub` and the sentence about
 * Basic auth, and that is exactly as far as a reader got: the next question is what a capability
 * bag looks like, and the answer lived in three example directories in a git repository the
 * customer does not have. The first wall a new user hits is a blank `capabilities: {}`.
 */
function connectSuiteCard() {
  const origin = location.origin;
  const region = snippetRegion();
  const lang = SNIPPET_LANGS.some(([id]) => id === state.org.snippetLang) ? state.org.snippetLang : 'wdio';
  const code = hubSnippet(lang, { origin, region });

  return card('Connect your suite', {
    aside: h('div', { class: 'row tight' }, SNIPPET_LANGS.map(([id, label]) => h('button', {
      class: `btn tiny${id === lang ? ' primary' : ' ghost'}`,
      type: 'button',
      onclick: () => { state.org.snippetLang = id; render(); },
    }, label))),
  },
    h('p', { class: 'caption' },
      'Your suite already speaks WebDriver, so three things change: the hub it points at, the key '
      + 'it sends, and one capability naming the pool to allocate from. Everything else — the '
      + 'page objects, the selectors, the runner — is untouched.'),
    h('div', { class: 'mt-sm' }, copyrow(webdriverUrl())),

    h('div', { class: 'mt-md' }, snippetBlock(code)),
    h('div', { class: 'row tight mt-sm' },
      btn('Copy the snippet', 'tiny ghost', async () => {
        try {
          await navigator.clipboard.writeText(code);
          toast('Copied', 'Paste it where your suite builds its driver.');
        } catch { toast('Could not copy', 'Select the block and copy it manually.', 'bad'); }
      })),

    /**
     * SAID ON THE PAGE, not only in the snippet's comments. The region is the one value here the
     * console filled in from the farm, and a reader who does not know that will edit it to
     * something plausible and get a queue that never drains.
     */
    h('p', { class: 'caption mt-md', text:
      region === 'your-region'
        ? 'This farm has no devices registered yet, so the region above is a placeholder — it is the '
          + 'one value the snippet cannot guess. The Fleet page names the pools once a machine has paired.'
        : `The region is this farm’s own: ${region}. The allocator picks the device — there is no way to ask for a named one.` }),
    h('p', { class: 'caption mt-sm', text:
      'The REST API under /v1 takes the same key as `Authorization: Bearer <key>`; only the '
      + 'WebDriver hub uses the Basic form, because a WebDriver client is handed one URL and offers '
      + 'no other hook.' }),
  );
}

/** Every capability the hub takes, so nobody has to guess at a vendor namespace. */
function capabilitiesCard() {
  return card('Capabilities the hub takes', {},
    h('p', { class: 'caption' },
      'Anything else under the mfarm: prefix is REFUSED rather than ignored — mfarm:appid and '
      + 'mfarm:appId differ by one character, and silently discarding an instruction is worse than '
      + 'failing, because the run continues and reports something.'),
    h('div', { class: 'stack tight mt-md' }, HUB_CAPABILITIES.map(([name, what]) =>
      h('p', { class: 'caption' },
        h('code', { text: `mfarm:${name}` }),
        ' — ',
        what))),
  );
}

/**
 * The keys, with the dead ones folded away.
 *
 * THE PAGE USED TO CONTRADICT ITS OWN HEADING. The head said "1 active API key" and the card below
 * listed four, because every key this org had ever held was rendered in one flat list with a word
 * on it. Rotation is the thing this card exists to make possible, and rotation is precisely the
 * activity that fills the list with keys that no longer work — so the page got harder to use each
 * time somebody did the right thing.
 *
 * EXPIRED COUNTS AS DEAD, which is the second half of the same defect. `authenticate()` returns
 * null for an expired key exactly as it does for nonsense, so a key past its date authenticates
 * nothing; it was nevertheless counted as active in the heading and drawn among the working ones.
 */
function keySplit() {
  return {
    active: state.org.keys.filter((k) => !k.revokedAt && !k.expired),
    retired: state.org.keys.filter((k) => k.revokedAt || k.expired),
  };
}

function keysCard(admin, pending) {
  const { active, retired } = keySplit();
  const shown = state.org.retiredKeys;
  const revoked = retired.filter((k) => k.revokedAt).length;
  const expired = retired.length - revoked;
  // The real counts in the label, always — the same rule the Tests card keeps. A disclosure that
  // does not say how much is behind it is a control somebody has to press to find out whether they
  // wanted to press it.
  const words = [revoked ? `${revoked} revoked` : null, expired ? `${expired} expired` : null]
    .filter(Boolean).join(' and ');

  return card('API keys', {}, pending || [
    state.org.keys.length === 0
      ? empty('No API keys yet.', 'A key is what a CI job or an Appium suite authenticates with.')
      : null,
    state.org.keys.length && !active.length
      ? empty('Nothing here authenticates.', `Every key this organisation holds is ${words}.`)
      : null,
    active.length ? h('div', { class: 'stack' }, active.map(keyRow(admin))) : null,
    retired.length
      ? h('p', { class: 'row tight mt-md' },
          btn(shown ? `Hide ${words}` : `Show ${words}`, 'tiny ghost',
            () => { state.org.retiredKeys = !shown; render(); }))
      : null,
    shown && retired.length
      ? h('div', { class: 'stack mt-sm' }, retired.map(keyRow(admin)))
      : null,
    h('p', { class: 'caption mt-md', text:
      'A key belongs to the organisation, not to you. Revoking one stops every job holding it at '
      + 'once, so give CI its own rather than sharing the one on your laptop.' }),
  ]);
}

function screenSettings() {
  const pending = orgGate();
  const admin = isOrgAdmin();
  const { active } = keySplit();

  return [
    pageHead([{ label: 'Organisation' }], 'Settings',
      `${active.length} active API ${active.length === 1 ? 'key' : 'keys'}`,
      admin ? btn('New API key', 'primary', () => createKey()) : null),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        state.org.newKey ? card(`Your new key — ${state.org.newKeyLabel || ''}`.trim().replace(/ —$/, ''), { class: 'highlight' },
          h('p', { class: 'caption' },
            'Copy this now. It is not stored anywhere and cannot be shown again — if you lose it, '
            + 'revoke it and make another.'),
          h('p', { class: 'mono selectable keyplain', text: state.org.newKey }),
          h('div', { class: 'row tight mt-sm' },
            btn('Copy', 'tiny', async () => {
              try {
                await navigator.clipboard.writeText(state.org.newKey);
                toast('Copied', 'The key is on your clipboard.');
              } catch { toast('Could not copy', 'Select the text and copy it manually.', 'bad'); }
            }),
            btn('Done', 'tiny ghost', () => { state.org.newKey = null; state.org.newKeyLabel = null; render(); }),
          ),
        ) : null,

        keysCard(admin, pending),
        /**
         * Directly under the keys, and above retention, because that is the order the questions
         * arrive in: a person makes a key, and the very next thing they need is where to put it.
         * Evidence retention is an administrative setting somebody comes back for.
         */
        connectSuiteCard(),
        capabilitiesCard(),
        retentionCard(admin),
        mfaCard(admin),
      ),
      h('div', { class: 'rail' },
        appearanceCard(),
      ),
    ),
  ];
}
/**
 * Add a person, or reset one's password.
 *
 * One dialog for both because the endpoint is one upsert, and because the difference a person cares
 * about — "this address already exists, so this is a reset" — is something the server decides, not
 * the form. Generating the password rather than asking for one keeps a farm from filling up with
 * `password123`; it stays editable because sometimes you want to hand over something sayable.
 */
function addMemberDialog(existing) {
  const generated = randomPassword();
  const emailInput = h('input', {
    class: 'field', type: 'email', placeholder: 'someone@company.com',
    value: existing?.email || '', disabled: Boolean(existing), autocomplete: 'off',
  });
  const passInput = h('input', { class: 'field mono', type: 'text', value: generated, autocomplete: 'off' });
  const roleSelect = h('select', { class: 'field' },
    ['member', 'admin', 'owner'].map((r) =>
      h('option', { value: r, selected: (existing?.role || 'member') === r, text: r })));

  formDialog({
    title: existing ? `Reset password for ${existing.email}` : 'Add someone',
    lead: existing
      ? 'Their existing browser sessions end immediately. Tell them the new password yourself — there is no email on this farm. '
        + 'A person who also belongs to another organisation keeps their own password; only they can change it.'
      : 'No invite is sent. Copy the password and pass it on yourself. If they already have an account on this farm, '
        + 'empty the password: they are added with the one they have.',
    fields: [
      existing ? null : h('label', { class: 'stack tight' }, h('span', { class: 'micro', text: 'Email' }), emailInput),
      h('label', { class: 'stack tight' }, h('span', { class: 'micro', text: 'Password' }), passInput),
      h('label', { class: 'stack tight' }, h('span', { class: 'micro', text: 'Role' }), roleSelect),
    ],
    submit: existing ? 'Reset password' : 'Add',
    onSubmit: async () => {
      const email = (existing?.email || emailInput.value).trim();
      const password = passInput.value;
      const role = roleSelect.value;
      // A refusal is thrown to the dialog, which keeps the generated password and the role on screen
      // (#332). It used to close and toast, so a typo in the address cost the person both.
      const out = await api('/v1/account/members', { method: 'POST', body: { email, password, role } });
      // `passwordSet` and not `created`: an existing person added from another organisation keeps
      // their own password, so "not created" no longer means "reset" (D127).
      const done = out.created ? 'Added' : out.passwordSet ? 'Password reset' : out.added ? 'Added' : 'Role changed';
      toast(done, out.passwordSet
        ? `${email} · ${out.member.role} · password ${password}`
        : `${email} · ${out.member.role} · they sign in with their own password`);
      await refreshAfterDone(done, refreshOrg);
      render();
    },
  });
}

/** For somebody who lost their phone and their recovery codes (ADR-0073). Same rule as a password reset. */
function resetMemberMfa(m) {
  confirmDialog({
    title: `Turn off two-step sign-in for ${m.email}?`,
    lead: 'Their password alone will sign them in until they turn it on again. Do this only when you know it is them asking.',
    removes: ['Their authenticator app', 'Their recovery codes'],
    confirm: 'Turn off',
    onConfirm: async () => {
      await api(`/v1/account/members/${m.userId}/mfa`, { method: 'DELETE' });
      await refreshOrg();
      render();
      toast('Turned off', `${m.email} signs in with their password alone.`);
    },
  });
}

function removeMember(m) {
  confirmDialog({
    title: `Remove ${m.email}?`,
    lead: 'They are signed out immediately and lose access to this farm.',
    removes: ['Their sign-in to this organisation', 'Every browser session they currently hold'],
    keeps: 'API keys are unaffected — they belong to the organisation, not to a person.',
    confirm: 'Remove',
    onConfirm: async () => {
      try {
        await api(`/v1/account/members/${m.userId}`, { method: 'DELETE' });
        await refreshOrg();
        render();
        toast('Removed', `${m.email} can no longer sign in.`);
      } catch (e) {
        toast('Could not remove', e.message, 'bad');
      }
    },
  });
}

/**
 * Mint a key, having first asked what it is for.
 *
 * THIS USED TO BE ONE CLICK AND NO DIALOG, and that is the defect ADR-0034 is about. An
 * exploratory press during an audit produced a live org-wide credential that never expired, and
 * the only thing separating it from the CI key beside it was a timestamp. The cost is not that one
 * key is too powerful — it is that with four unlabelled prefixes nobody can revoke any of them
 * without gambling on whether CI stops, so nobody ever rotates.
 */
/**
 * One API key, said in the order somebody deciding whether to revoke it reads.
 *
 * THE LABEL IS THE HEADING AND THE PREFIX IS SECONDARY, which is the inversion that matters: the
 * prefix identifies the key to the SYSTEM and the label identifies it to the PERSON, and the person
 * is the one holding the Revoke button. Before migration 049 there was only the prefix, so this
 * card listed four indistinguishable credentials.
 */
function keyRow(admin) {
  return (k) => {
    // Dead for a different reason than revoked, and the distinction is worth a word: a revoked key
    // was somebody's decision, an expired one is the clock doing what it was told, and "why did CI
    // stop" has a different answer in each case.
    const state = k.revokedAt ? 'revoked' : k.expired ? 'expired' : null;

    /**
     * NULL IS NOT "NEVER USED" and must not be rendered as it.
     *
     * `last_used_at` starts null for every key that existed before 049, including ones in daily
     * use. Printing "never used" over a live CI credential would be an invitation to revoke it, so
     * the honest sentence names the column's age rather than the key's.
     */
    const used = k.lastUsedAt
      ? `last used ${when(k.lastUsedAt)}`
      : 'not used since this farm started recording it';

    return h('div', { class: 'inset row between' },
      h('div', { class: 'stack tight' },
        h('span', { class: 'row tight' },
          h('strong', { text: k.label }),
          state ? h('span', { class: 'pill', text: state }) : null,
          // Only the narrow scope is called out. A badge on every row would be noise, and `full`
          // is the one worth noticing -- it is the key that can delete a recording.
          k.scope === 'full' ? h('span', { class: 'pill', text: 'full' }) : null),
        h('span', { class: 'row tight' },
          h('span', { class: 'mono secondary', text: `${k.prefix}…` }),
          h('span', { class: 'caption', text: used })),
        h('p', { class: 'caption', text: [
          k.revokedAt ? `revoked ${when(k.revokedAt)}` : `created ${when(k.createdAt)}`,
          k.createdBy ? `by ${k.createdBy}` : null,
          k.revokedAt ? null : k.expiresAt ? `${k.expired ? 'expired' : 'expires'} ${when(k.expiresAt)}` : 'no expiry',
        ].filter(Boolean).join(' · ') }),
      ),
      admin && !k.revokedAt ? btn('Revoke', 'tiny danger', () => revokeKey(k)) : null,
    );
  };
}

function createKey() {
  const labelInput = h('input', {
    class: 'field', type: 'text', placeholder: 'gha-qa', autocomplete: 'off', maxLength: 120,
  });
  // `automation` first AND selected: the narrow one is the common case, and a list whose first
  // entry is the powerful one is a list that gets accepted without reading.
  const scopeSelect = h('select', { class: 'field' },
    h('option', { value: 'automation', selected: true, text: 'Automation — run tests' }),
    h('option', { value: 'full', text: 'Full — run tests and delete evidence' }));
  const expirySelect = h('select', { class: 'field' },
    h('option', { value: '90', selected: true, text: '90 days' }),
    h('option', { value: '30', text: '30 days' }),
    h('option', { value: '365', text: 'A year' }),
    h('option', { value: '', text: 'Never' }));

  formDialog({
    title: 'New API key',
    lead: 'The key itself is shown once and never again. What you write here is how you will recognise it later.',
    fields: [
      h('label', { class: 'stack tight' },
        h('span', { class: 'micro', text: 'What is it for' }), labelInput,
        h('p', { class: 'caption', text: 'The name of the job or suite that will hold it. Revoking a key you cannot identify is a guess.' })),
      h('label', { class: 'stack tight' },
        h('span', { class: 'micro', text: 'Scope' }), scopeSelect,
        h('p', { class: 'caption', text: 'Automation covers everything a test run does. Full additionally lets the key delete recordings, screenshots and logs — which a CI job has no reason to do.' })),
      h('label', { class: 'stack tight' },
        h('span', { class: 'micro', text: 'Expires' }), expirySelect,
        h('p', { class: 'caption', text: 'An expiry is what turns rotation from a plan into a default. A key with none works until somebody revokes it.' })),
    ],
    submit: 'Create key',
    onSubmit: async () => {
      const label = labelInput.value.trim();
      // Thrown, so the dialog says it under the fields and stays open (#332).
      if (!label) throw new Error('A key needs a label. Say what it is for, so it can be recognised later.');
      const days = expirySelect.value;
      const { key } = await api('/v1/account/api-keys', {
        method: 'POST',
        body: { label, scope: scopeSelect.value, ...(days ? { expiresInDays: Number(days) } : {}) },
      });
      // Held in memory only, and only until the person dismisses it. The server keeps a hash.
      state.org.newKey = key.plaintextShownOnce;
      state.org.newKeyLabel = key.label;
      // Rendered whatever the refresh does: the key is shown once, and a failed list read must not
      // be the reason it was never seen.
      await refreshAfterDone('Key created', refreshOrg);
      render();
    },
  });
}

function revokeKey(k) {
  confirmDialog({
    title: `Revoke ${k.prefix}…?`,
    lead: 'Every job authenticating with this key stops working at once.',
    removes: ['Any CI job or Appium suite using this key'],
    keeps: 'Sessions already running are not interrupted; the key just cannot start new ones.',
    confirm: 'Revoke',
    onConfirm: async () => {
      try {
        await api(`/v1/account/api-keys/${k.prefix}`, { method: 'DELETE' });
        await refreshOrg();
        render();
        toast('Revoked', `${k.prefix}… no longer authenticates.`);
      } catch (e) {
        toast('Could not revoke', e.message, 'bad');
      }
    },
  });
}

/** Readable, and long enough that the scrypt cost is not the only defence. */
function randomPassword() {
  const words = ['harbour', 'granite', 'lantern', 'meadow', 'compass', 'thicket', 'cobalt',
    'juniper', 'kettle', 'marble', 'orchid', 'pewter', 'quarry', 'saffron', 'tundra', 'walnut'];
  const pick = () => words[crypto.getRandomValues(new Uint32Array(1))[0] % words.length];
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 90 + 10;
  return `${pick()}-${pick()}-${pick()}-${n}`;
}

/** Exported for the same reason `state` is: the smoke test builds every one of these. */
export const SCREENS = {
  launch: () => screenLaunch(),
  launching: () => screenLaunching(state.route.id),
  fleet: () => screenFleet(),
  devices: () => screenDevices(),
  device: () => screenDevice(state.route.id),
  apps: () => screenApps(),
  sessions: () => screenSessions(),
  runs: () => screenRuns(),
  run: () => screenRun(state.route.id),
  cockpit: () => screenCockpit(state.route.id),
  queue: () => screenQueue(),
  health: () => screenHealth(),
  infra: () => screenInfra(),
  agents: () => screenAgents(),
  tunnels: () => screenTunnels(),
  ai: () => screenAi(),
  airun: () => screenAiRun(),
  team: () => screenTeam(),
  audit: () => screenAudit(),
  settings: () => screenSettings(),
};

/**
 * A render is deferred while a pointer is held down, and resumed on release.
 *
 * `replaceChildren` throws away the node a click is travelling to, and the browser then has no
 * common target for mousedown and mouseup — so the click never happens. Polling every five seconds
 * makes that a routine occurrence rather than a rare one, and the button it eats might be Release.
 */
let pointerDown = false;
let renderQueued = false;

document.addEventListener('pointerdown', () => { pointerDown = true; });
for (const ev of ['pointerup', 'pointercancel']) {
  document.addEventListener(ev, () => {
    pointerDown = false;
    if (renderQueued) { renderQueued = false; setTimeout(render, 0); }
  });
}

/**
 * EXPORTED so a test can drive the real loop.
 *
 * Every screen function is already reachable through `SCREENS`, and that is not enough for one
 * class of defect: a screen whose loading branch schedules another render. The cycle only exists
 * when `render` is on both ends of it, so a test that calls screen functions cannot see it — which
 * is exactly how a tab-pinning loop shipped in `screenInfra` and was found by opening the page.
 */
/**
 * WHAT THE BROWSER TAB SAYS (2026-09-27, proposal 6). Every tab of this console read "MFARM Console",
 * so three runs open side by side were three identical tabs, and the history menu was a column of the
 * same words. A page's own name first, then the product — the part a narrow tab keeps is the useful one.
 */
const PAGE_TITLES = {
  fleet: 'Fleet', devices: 'Devices', apps: 'Apps', sessions: 'Sessions', runs: 'Runs', queue: 'Queue',
  health: 'Health', launch: 'Start a device', launching: 'Starting a device', agents: 'Agents',
  tunnels: 'Tunnels', team: 'Team', audit: 'Audit log', settings: 'Settings', infra: 'Infrastructure', ai: 'AI testing',
};

export function documentTitle() {
  const r = state.route || {};
  let title = PAGE_TITLES[r.name] || 'Console';
  if (r.name === 'airun') {
    const run = state.ai.detail?.aiRun?.id === r.id ? state.ai.detail.aiRun : null;
    // Masked by the API before it ever gets here, so a PIN in a task never reaches a tab or history.
    title = run?.prompt ? `AI run · ${aiClip(run.prompt, 60)}` : 'AI run';
  } else if (r.name === 'ai') {
    title = r.lens === 'new' ? 'New AI run' : r.lens === 'explore' ? 'AI Explore' : r.lens === 'tests' ? 'Saved AI tests' : r.lens === 'secrets' ? 'AI secrets' : r.lens === 'personas' ? 'AI personas'
      : r.lens === 'missions' ? 'Missions' : r.lens === 'approvals' ? 'Approvals' : 'AI testing';
  } else if (r.name === 'run') {
    title = `Run ${state.runDetail?.run?.runId || String(r.id || '').slice(0, 8)}`;
  } else if (r.name === 'cockpit') {
    const sess = state.sessions.find((x) => x.id === r.id) || (state.detail?.id === r.id ? state.detail : null);
    title = sess ? `Session · ${deviceLabel(sess)}` : 'Session';
  } else if (r.name === 'device') {
    const d = deviceById(r.id);
    title = d ? `Device · ${deviceName(d)}` : 'Device';
  } else if (r.name === 'infra' && r.lens && r.lens !== 'overview') {
    title = `Infrastructure · ${(INFRA_SECTIONS.find(([k]) => k === r.lens) || [])[1] || r.lens}`;
  } else if (r.name === 'fleet' && r.lens && r.lens !== 'capacity') {
    title = `Fleet · ${(LENSES.find(([k]) => k === r.lens) || [])[1] || r.lens}`;
  }
  return `${title} · MFARM`;
}

export function render() {
  if (!state.me) return;
  if (pointerDown) { renderQueued = true; return; }
  renderChrome();
  const main = $('main');

  /**
   * WAS THE PERSON TYPING ON THE DEVICE?
   *
   * `replaceChildren` below detaches every child, and detaching a focused element BLURS it. The
   * device video survives a render — `state.stage` keeps the node and its stream alive — but its
   * focus does not, so the keyboard silently stopped being routed to Android on whatever render
   * happened next. With a five-second poll that means typing worked only in the gap between
   * renders: the first few characters of an email address landed, the rest went nowhere, and the
   * screen gave no sign which was which.
   *
   * Checked before and restored after, rather than always focusing the video — stealing focus from
   * someone filling in a dialog would be a worse bug than the one this fixes.
   */
  const wasTypingOnDevice = document.activeElement?.classList?.contains('dev-video');
  const typing = fieldInUse();

  main.replaceChildren();
  add(main, [state.me?.mfa?.enrollmentRequired ? screenMfaRequired() : (SCREENS[state.route.name] || SCREENS.devices)()]);
  // A workspace scrolls inside its panels, never as a page — see `.main[data-layout]`.
  main.dataset.layout = main.firstElementChild?.classList?.contains('ws') ? 'workspace' : 'page';
  // Everything below re-attaches live state to the nodes that were just created. A render throws
  // the previous DOM away wholesale, so a <video> loses its stream, the log dock comes back empty,
  // and the vitals reset to em-dashes — none of which is a state change, so none of it belongs in
  // the tree the screen functions build.
  attachVideo();
  paintLog();
  paintVitals();
  paintHighlight();
  paintAiPanel();
  document.title = documentTitle();

  // Put the keyboard back where it was. `preventScroll` because the device panel may sit below the
  // fold on a short window, and yanking the page to it every five seconds is its own bug.
  if (wasTypingOnDevice) {
    document.querySelector('.dev-video')?.focus({ preventScroll: true });
  }
  restoreField(typing);
}

/**
 * THE FIELD A PERSON IS TYPING IN, so a render cannot take it from them.
 *
 * The same blur the device video had, for every text box: `replaceChildren` detaches the focused
 * <textarea>, and the rebuilt one has the draft (it lives in `state`) but not the focus or the
 * caret — so whatever was typed next went nowhere. The AI screen re-checks its go / no-go every five
 * seconds (ADR-0044), which made that a sentence cut off mid-word rather than a rare race.
 *
 * Only a field with an `id` is followed, because the id is how the rebuilt one is found; one without
 * is left alone rather than guessed at.
 */
function fieldInUse() {
  const el = document.activeElement;
  if (!el || !el.id || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return null;
  let start = null;
  let end = null;
  try { start = el.selectionStart; end = el.selectionEnd; } catch { /* <select>, and input types with no caret */ }
  return { id: el.id, start, end, scrollTop: el.scrollTop };
}

function restoreField(typing) {
  if (!typing) return;
  const el = document.getElementById(typing.id);
  if (!el || el === document.activeElement || typeof el.focus !== 'function') return;
  el.focus({ preventScroll: true });
  if (typing.start !== null && typeof el.setSelectionRange === 'function') {
    try { el.setSelectionRange(typing.start, typing.end); } catch { /* the value got shorter under it */ }
  }
  if (typing.scrollTop) el.scrollTop = typing.scrollTop;
}

/**
 * A render on the next turn of the loop.
 *
 * Used by everything the live connection calls back into. `ensureLive` runs DURING a render (the
 * cockpit is what knows a viewer is wanted), and `connect()` reports its first state change
 * synchronously — so calling `render()` from there would re-enter a render that is still building
 * the tree it is about to discard.
 */
function scheduleRender() { setTimeout(render, 0); }

/**
 * The 1s tick. It repaints counters and touches nothing else.
 *
 * Deliberately NOT a re-render: see `ticker()`. Rebuilding the page under a person's cursor loses
 * clicks, and on this console a lost click is a device that did not get released.
 */
function startTick() {
  if (state.tick) clearInterval(state.tick);
  state.tick = setInterval(() => {
    if (!state.me || document.hidden) return;
    for (const n of document.querySelectorAll('[data-tick]')) paintTicker(n);
    for (const i of document.querySelectorAll('.bar.lease > i')) paintBar(i);
    renderChrome();
  }, 1000);
}

/**
 * Polling rather than a socket: the fleet is small, the page is open on a desk, and a poll cannot
 * get stuck half-connected the way a socket can. Paused while the tab is hidden so a forgotten tab
 * does not bill the API all weekend.
 */
/**
 * What the POLL is allowed to change, reduced to a comparable string.
 *
 * The five-second poll used to call `render()` unconditionally, and `render()` throws the whole
 * screen away and rebuilds it. On the cockpit that meant a full teardown every five seconds while
 * someone watched video and read a log — the source of the periodic hitch, of the focus loss fixed
 * earlier, and of the pointer-down guard that exists because a render can eat the click travelling
 * to a button.
 *
 * Almost every poll changes nothing: two devices, the same session, the same actions. So compare
 * first and skip.
 *
 * SCOPED TO THE POLL'S OWN WRITES, deliberately, and that is what makes this safe rather than
 * clever. `refreshDevices`, `refreshSessions`, `refreshActions`, `refreshApps`, `refreshHeld` and
 * `loadSessionDetail` write exactly these fields and nothing else. Every OTHER thing the screen
 * depends on — the route, the live connection state, the org screens, a dialog — is changed by code
 * that calls `render()` itself, so none of it can go stale behind this check. A general "did
 * anything change" over all of `state` would be both slower and wrong: it would keep re-rendering
 * for `liveStats`, which is sampled every second and is painted, not rendered.
 *
 * `fetchedAt` and the data-plane token are excluded: both change on every fetch and neither is
 * drawn. Including them would make the signature differ every time and quietly disable this.
 */
export function pollSignature() {
  const stable = (o) => {
    if (!o) return null;
    const { fetchedAt, dataPlane, ice, ...rest } = o;
    return { ...rest, dp: dataPlane?.browserEndpoint ?? null };
  };
  return JSON.stringify({
    devices: state.devices,
    forgotten: (state.forgotten || []).map((f) => f.id).join(','),
    available: state.available,
    sessions: state.sessions,
    apps: state.apps,
    actions: state.actions,
    held: stable(state.held),
    detail: stable(state.detail),
    // The device page's own read, without its clock, and its quarantine history (#331, #333).
    device: state.deviceDetail?.device ?? null,
    quarantineLog: state.quarantineLog
      ? `${state.quarantineLog.id}:${(state.quarantineLog.events || []).length}` : '',
    // Which evidence exists, by id: a release capture landing has to repaint the page (#341).
    artifacts: `${state.artifacts.sessionId}:${state.artifacts.items.map((a) => a.id).join(',')}`,
    error: state.error,
    /**
     * Rounded to the MINUTE, deliberately. Including raw uptime would make the signature differ on
     * every poll and re-render the whole console every five seconds — which is exactly what
     * `pollSignature` exists to avoid. A minute is the resolution the segment displays anyway.
     */
    burn: state.hosts.list
      .map((h) => `${h.id}:${h.uptimeSeconds === null ? '-' : Math.floor(h.uptimeSeconds / 60)}`)
      .join(','),
    /**
     * The infrastructure page's own signature, at the resolution it DISPLAYS.
     *
     * Not `generatedAt`, which differs on every single poll and would re-render the whole screen
     * every five seconds — the exact thing `pollSignature` exists to avoid, and worse here than
     * anywhere because this page is read while somebody hovers a host card. Health, power, freshness
     * and the alert set are what change the pixels; uptime is rounded to the minute like the burn
     * segment above it, and the money follows from it.
     */
    infra: state.infra.data ? [
      state.infra.data.health?.overall,
      state.infra.error || '',
      // Whether the "stopped refreshing" banner is up (#345). Fresh data that matches the old put
      // nothing else in here that changed, so the banner stayed for up to a minute after the poll
      // had resumed. On or off, never the age: the age moves every poll.
      infraIsStale(state.infra.data) ? 'stale' : 'fresh',
      ...(state.infra.data.hosts || []).map((h) => `${h.id}:${h.power}:${h.reachability}:`
        + `${h.machine?.status}:${h.uptimeSeconds === null ? '-' : Math.floor(h.uptimeSeconds / 60)}:`
        + `${(h.alerts || []).map((a) => a.code).join('|')}`),
      // Connected or away, and what it carries. Not its heartbeat age, which moves on every poll.
      ...(state.infra.data.enrolled || []).map((h) => `e:${h.id}:${h.power}:${h.devices?.total}:`
        + `${h.devices?.ready}:${h.maintenance?.drained ? 'd' : ''}`),
      ...(state.infra.data.retired || []).map((h) => `r:${h.id}`),
    ].join(',') : '',
  });
}

function startPoll() {
  if (state.poll) clearInterval(state.poll);
  state.poll = setInterval(pollOnce, 5000);
}

/**
 * ONE TURN OF THE POLL, exported so a test can run it. It was an anonymous function inside
 * `setInterval`, so nothing the poll did or failed to do could be tested without waiting on a
 * timer, and none of it was: the device page went without re-reading its device for as long as
 * this existed (#331).
 */
export async function pollOnce() {
  if (document.hidden || !state.me) return;
  try {
    const before = pollSignature();
    // `refreshHosts` rides the poll so the cost segment keeps counting up while somebody watches
    // it, which is the entire point of a number that is supposed to make them act.
    /**
     * WHAT ARRIVED IS DRAWN EVEN WHEN SOMETHING ELSE WAS REFUSED (D81). This was `Promise.all`, so
     * one refused request of the four threw before `render()`, and a device list that HAD landed
     * stayed off the screen until a whole turn got through.
     */
    const firstFour = await Promise.allSettled([refreshDevices(), refreshSessions(), refreshActions(), refreshHosts()]);
    const refused = firstFour.find((r) => r.status === 'rejected');
    if (refused) {
      if (pollSignature() !== before) render();
      throw refused.reason;
    }
    if (state.route.name === 'apps') await refreshApps();
    /**
     * The operations payload, ONLY while somebody is looking at it.
     *
     * `GET /v1/infra/overview` runs a database probe, five grouped queries and a fortnight of
     * interval arithmetic. That is the right price for a page an operator is watching during an
     * incident and the wrong one to pay twelve times a minute on a console parked on Fleet.
     *
     * `refreshHosts` above still rides every poll, because the nav badge is drawn from `state.infra`
     * only once it exists — and the dot must not be the reason this runs.
     */
    if (state.route.name === 'infra') await refreshInfra();
    /**
     * AI runs, ONLY while one is moving and somebody is looking at it. A finished run never
     * changes again, so a parked tab costs nothing; a running one gets a new step every few
     * seconds, which is the thing a person opened the page to watch.
     */
    if (state.route.name === 'ai' && state.ai.runs.some((r) => AI_ACTIVE.has(r.status))) {
      await loadAiRuns();
      // An exploration being watched: its findings arrive as its personas find them.
      const build = state.route.lens === 'explore' ? aiExploreBuild() : null;
      if (build && state.ai.runs.some((r) => (r.mode === 'explore' || r.mode === 'crawl') && r.appRef === build && AI_ACTIVE.has(r.status))) {
        await loadAiFindings(build);
        await loadAiScreenMap(build);
      }
    }
    // Every tick while an AI screen is open: a provider limited until 19:23 re-enables Start at
    // 19:23 without anybody reloading, and a host that just stopped disables it within seconds.
    if (state.route.name === 'ai' || state.route.name === 'airun') await loadAiReadiness();
    // Arc: the queue on any AI page (its tab counts it), and a running mission (the stream's fallback).
    if (state.route.name === 'ai') await loadApprovals();
    if (state.route.name === 'ai' && state.route.lens === 'missions') {
      const open = state.route.intent?.m;
      if (open && state.ai.mission?.id === open && state.ai.mission.mission?.state === 'running') await loadMission(String(open));
      else if (!open && state.ai.missions.items.some((m) => m.state === 'running')) await loadMissions();
    }
    if (state.route.name === 'airun' && state.ai.detail?.aiRun?.id === state.route.id
        && AI_ACTIVE.has(state.ai.detail.aiRun.status)) {
      await loadAiRun(state.route.id);
    }
    // Proposal 20: a run this tab started or watched, finishing while the person is elsewhere.
    await checkWatchedRuns();
    await refreshHeld();
    if (state.route.name === 'cockpit' && state.detail?.id === state.route.id
        && Date.now() - (state.detail.fetchedAt || 0) > 10_000) {
      await loadSessionDetail(state.route.id);
    }
    /**
     * A DEVICE PAGE RE-READS ITS DEVICE (#331). The detail is the only source of "Host last
     * seen", the last reset and the reset attempts, and it is what the page draws the device's
     * state from. Nothing re-read it while the page stayed open, so a host beating every ten
     * seconds aged on screen into a dead one. Same ten seconds as the cockpit's session.
     */
    if (state.route.name === 'device' && state.deviceDetail?.id === state.route.id
        && Date.now() - (state.deviceDetail.fetchedAt || 0) > 10_000) {
      await Promise.all([loadDevice(state.route.id), loadQuarantineLog(state.route.id)]);
    }
    // A session released moments ago is still receiving its log and final screenshot (#341).
    if (state.route.name === 'cockpit' && state.detail?.id === state.route.id
        && evidenceSettling(state.detail)) {
      await loadArtifacts(state.route.id, { again: true });
    }
    if (state.error) clearToast('api-down');
    state.error = null;
    state.lastGoodAt = Date.now();
    // Only rebuild the screen when the poll actually brought something new. The header counters
    // and every elapsed-time field are repainted by the one-second tick regardless, so a skipped
    // render leaves nothing stale — it just leaves the DOM alone.
    if (pollSignature() !== before) render();
  } catch (err) {
    // THE SESSION ENDED, THE CONNECTION DID NOT (#364). A 401 has already taken the person to the
    // sign-in screen; "Lost the connection … Retrying" over it was false on both counts.
    if (!state.me) return;
    /**
     * A FAILED POLL MUST NOT BLANK A WORKING PAGE. Never a skeleton, never an empty state — the
     * console keeps its last-known data and says how old it is.
     *
     * The age is the half that makes this useful. "Connection lost" tells somebody something is
     * wrong and leaves them unable to judge whether what is on screen is worth acting on; "from
     * 40 seconds ago" lets them decide for themselves. The toast is KEYED, so it is rewritten in
     * place every five seconds as that number grows rather than stacking, and it is removed the
     * moment a poll succeeds.
     */
    state.error = err.message;
    const stale = state.lastGoodAt ? ago(new Date(state.lastGoodAt).toISOString()) : null;
    /**
     * A REFUSAL IS NOT A LOST CONNECTION (D120). The farm answered, and said to wait: this console
     * (with any others open as the same person) asked too often this minute. "Lost the connection"
     * sent people looking at their network while the farm was up, for up to a minute at a time.
     */
    if (err.status === 429) {
      toast(
        'The farm is limiting this console',
        `Too many requests this minute from your open consoles. Showing what we last knew${stale ? `, from ${stale}` : ''}.`
          + (err.retryAfter ? ` Asking again in ${err.retryAfter}s.` : ' Retrying.'),
        'warn',
        { key: 'api-down' },
      );
      return;
    }
    toast(
      'Lost the connection to the farm',
      stale
        ? `Showing what we last knew, from ${stale}. Retrying.`
        : 'Showing what we last knew. Retrying.',
      'bad',
      { key: 'api-down' },
    );
  }
}

/**
 * Coming back to a tab that was left in the background.
 *
 * Both the poll and the tick stop while the page is hidden, deliberately — a forgotten tab should
 * not bill the API all weekend. The cost is that everything on screen is as old as the moment it
 * was hidden, so the first thing a returning person sees is a stale lease and a stale fleet. This
 * catches up immediately instead of showing yesterday's numbers for up to five seconds.
 */
/**
 * …AND THE PAGE YOU ARE ON CATCHES UP TOO (#345). `refreshAll` reads the shared lists only, so the
 * Infrastructure page kept "This page has stopped refreshing" up, and a device page kept its "Host
 * last seen" from when the tab was hidden, until a later poll happened to re-read them. Exported, as
 * `pollOnce` is, so a test can run it: a listener on `document` is out of a test's reach.
 */
export async function onVisible() {
  if (document.hidden || !state.me) return;
  for (const n of document.querySelectorAll('[data-tick]')) paintTicker(n);
  const r = state.route;
  try {
    await Promise.all([
      refreshAll(),
      r.name === 'infra' ? refreshInfra() : null,
      r.name === 'device' && r.id ? Promise.all([loadDevice(r.id), loadQuarantineLog(r.id)]) : null,
      r.name === 'cockpit' && r.id && state.detail?.id === r.id ? loadSessionDetail(r.id) : null,
    ]);
    render();
  } catch { /* the poll will try again in five seconds */ }
}

document.addEventListener('visibilitychange', () => { void onVisible(); });

/* ---------------------------------------------------------------------------- sign in */

/**
 * The error row inside the modal. Separate from `showSignin` because the two are no longer the same
 * act: a failed sign-in shows a message WITHOUT re-opening or re-rendering anything, and re-running
 * `showSignin` for it would reset the overlay the person is already looking at.
 */
function showSigninError(message) {
  const row = $('signin-error');
  $('signin-error-text').textContent = message || '';
  row.hidden = !message;
  for (const id of ['email', 'password']) {
    if (message) $(id).setAttribute('aria-invalid', 'true');
    else $(id).removeAttribute('aria-invalid');
  }
}

/**
 * Show the sign-in screen.
 *
 * A MESSAGE IS THE DIFFERENCE. With one, something just happened that the person has to read and
 * act on — a session that expired underneath them, a login that was refused — so the modal opens
 * now and carries the reason. Without one this is a cold arrival, and the screen introduces itself
 * first: see `armSigninInvite`.
 */
function showSignin(message) {
  $('signin').hidden = false;
  $('console').hidden = true;
  showSigninError(message);
  if (message) { cancelSigninInvite(); openSigninOverlay('signin'); }
  else { openSigninOverlay(null); armSigninInvite(); }
}

/* ---------------------------------------------------------------- the invitation
 *
 * THE MODAL DOES NOT MEET YOU AT THE DOOR. Arriving to a password box on top of a page you have not
 * read is the whole reason a landing surface exists, and this one has something to say: it names
 * the three device kinds, states what the product does, and runs a diagram of a suite reaching
 * three devices and shipping. Covering that with a form before it has drawn a frame throws the page
 * away and asks for a credential instead.
 *
 * So: the pipeline runs ONE LAP, then the screen invites you in. Once. If you close it, it stays
 * closed and the header's "Sign in" button is how you come back — you are reading, and a modal that
 * reopens on its own is a page arguing with you.
 *
 * ONE LAP IS ASKED OF THE ANIMATION, NOT OF A NUMBER. `animationiteration` on the meter fill fires
 * at the exact moment the 18s loop closes, so the invitation lands on the beat rather than near it,
 * and it stays right if the loop is ever retimed — the duration lives in `signin.css` and nothing
 * here has to be kept in step with it.
 *
 * THE TIMER IS NOT A DUPLICATE OF THAT. It is what runs when there is no animation to ask: under
 * `prefers-reduced-motion` every animation on this screen is `none`, so `animationiteration` never
 * fires at all and without this the invitation would never arrive. It is deliberately much shorter
 * there — with nothing moving there is no lap to watch, and eighteen seconds of a still page before
 * anything happens is not respect, it is a hang. When motion IS on, the same timer sits just past
 * the loop as a backstop for the case where the element is missing.
 */
const SIGNIN_LOOP_MS = 18_000;   // matches the 18s pipeline loop in signin.css
const SIGNIN_STILL_MS = 4_000;   // no lap to wait for; long enough to read the page

/** Detaches whatever the pending invitation attached. Null when none is pending. */
let signinInvite = null;

function cancelSigninInvite() {
  if (!signinInvite) return;
  signinInvite();
  signinInvite = null;
}

function armSigninInvite() {
  cancelSigninInvite();

  const meter = document.querySelector('.si-meter-fill');
  // Optional-called: the console-screens suite renders this file against a DOM that has no
  // `matchMedia`, and an invitation timer is not worth throwing a page over. Absent means "motion
  // is on", which is the ordinary path and the safe assumption — the worst case is a longer wait.
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  const invite = () => {
    cancelSigninInvite();
    // Guarded because the wait is long enough for the world to have changed: a person can sign in
    // through another tab, and arriving to a modal over the console they are now looking at would
    // be worse than never inviting them at all.
    if (!$('signin').hidden && $('si-modal-layer').hidden && $('si-pop').hidden) {
      openSigninOverlay('signin');
    }
  };

  const onLap = () => invite();
  if (meter) meter.addEventListener('animationiteration', onLap);
  const timer = setTimeout(invite, reduced ? SIGNIN_STILL_MS : SIGNIN_LOOP_MS + 400);

  signinInvite = () => {
    clearTimeout(timer);
    if (meter) meter.removeEventListener('animationiteration', onLap);
  };
}

/* ---------------------------------------------------------------- the sign-in screen's overlays
 *
 * Two, and only ever one open: the sign-in modal and the "Pay as you use" popover. Both close on
 * the backdrop, on their own close button, and on Escape.
 *
 * THE MODAL IS OPEN ON ARRIVAL. This is the page you land on when you are not signed in, so
 * arriving with the form shut would make everybody's first action finding the button that opens the
 * thing they came for. Closing it is still possible and reveals the surface behind it.
 */
function openSigninOverlay(which) {
  const modal = $('si-modal-layer');
  const pop = $('si-pop');
  modal.hidden = which !== 'signin';
  pop.hidden = which !== 'pricing';
  $('si-scrim').hidden = !which;
  $('signin-open').setAttribute('aria-expanded', String(which === 'signin'));
  $('pricing-btn').setAttribute('aria-expanded', String(which === 'pricing'));
  // Autofocus on OPEN rather than the `autofocus` attribute, which fires once per document and so
  // does nothing the second time the modal is shown.
  if (which === 'signin') $('email').focus();
}

/**
 * PUT DOWN EVERYTHING THE CONSOLE HOLDS FOR THE PERSON WHO JUST LEFT (#364).
 *
 * Both ways out — the session dying under the page, and Sign out — used to stop the polls and
 * nothing else. Infrastructure's event stream stayed open behind the sign-in screen (a connection,
 * and a payload the API recomputes every two seconds), a cockpit's live connection to the device
 * kept streaming, and the "Lost the connection" toast stayed up over the sign-in form promising a
 * retry that would never come.
 */
function leaveConsole() {
  state.me = null;
  state.csrf = null;
  state.detail = null;
  state.held = null;
  if (state.poll) { clearInterval(state.poll); state.poll = null; }
  if (state.tick) { clearInterval(state.tick); state.tick = null; }
  closeOverlays();
  closeInfraStream();
  closeLive();
  clearToast('api-down');
}

/** The session ended underneath the page: password changed, removed from the org, another tab. */
export function signedOut() {
  leaveConsole();
  showSignin('Your session ended. Please sign in again.');
}

/**
 * Sign in.
 *
 * THE PENDING STATE DOES NOT TOUCH THE LABEL, and that is the design's motion language rather than
 * an omission: there is no spinner anywhere in this screen and no icon set to take one from, and
 * swapping "Sign in" for "Signing in…" reflows the button under the cursor at the moment it is
 * being pressed. Disabled plus opacity carries it, `aria-busy` says it to a screen reader, and the
 * button's box does not move.
 *
 * The three messages are the design's, verbatim. Empty fields are answered here rather than by the
 * browser's own `required` bubble, which is styled by the browser, positioned by the browser, and
 * says "Please fill out this field" in a voice that is not ours.
 */
$('signin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const b = $('signin-btn');
  if (b.disabled) return;

  const email = $('email').value.trim();
  const password = $('password').value;
  if (!email) { showSigninError('Enter the email your administrator gave you.'); $('email').focus(); return; }
  if (!password) { showSigninError('Enter your password.'); $('password').focus(); return; }

  b.disabled = true;
  $('signin-form').setAttribute('aria-busy', 'true');
  showSigninError('');
  try {
    let out;
    if (state.signinChallenge) {
      // The second step (ADR-0073): six digits are an app code, anything else a recovery code.
      const v = $('mfa-code').value.trim();
      if (!v) { showSigninError('Enter the code from your authenticator app.'); $('mfa-code').focus(); return; }
      out = await api('/v1/auth/mfa', { method: 'POST', body: {
        challenge: state.signinChallenge, ...(/^\d{6}$/.test(v.replace(/\s/g, '')) ? { code: v } : { recoveryCode: v }) } });
    } else {
      out = await api('/v1/auth/login', {
        method: 'POST',
        body: { email, password },
      });
    }
    if (out.mfaRequired) {
      state.signinChallenge = out.challenge;
      $('mfa-step').hidden = false;
      $('mfa-code').value = '';
      $('mfa-code').focus();
      return;
    }
    state.signinChallenge = null;
    $('mfa-step').hidden = true;
    state.csrf = out.csrfToken;
    $('password').value = '';
    await boot();
  } catch (err) {
    // 401 is the only status the design's sentence fits. This endpoint also rate-limits at ten
    // attempts a minute and answers 429 with how long to wait, and a farm that is down answers
    // nothing at all — telling either of those that their password is wrong sends somebody to reset
    // a password that is fine.
    if (state.signinChallenge && err.status === 401) {
      // A dead challenge sends the person back to the password; a wrong code keeps them on the code.
      if (err.code === 'challenge_expired' || /too many|expired|already used/.test(err.message)) {
        state.signinChallenge = null;
        $('mfa-step').hidden = true;
      }
      showSigninError(err.message);
    } else {
      showSigninError(err.status === 401 ? 'That password does not match this account.' : err.message);
    }
  } finally {
    b.disabled = false;
    $('signin-form').removeAttribute('aria-busy');
  }
});

/** Typing clears a visible error: it is about the previous attempt, not this one. */
for (const id of ['email', 'password']) {
  $(id).addEventListener('input', () => { if (!$('signin-error').hidden) showSigninError(''); });
}

$('signout').addEventListener('click', async () => {
  try { await api('/v1/auth/logout', { method: 'POST' }); } catch { /* leaving anyway */ }
  leaveConsole();
  showSignin();
});

/* ---------------------------------------------------------------- self-serve accounts (ADR-0076)
 *
 * Forgot password and Create an account, under the sign-in form, and the three links a mail can
 * carry: `#reset=`, `#verify=` and `#invite=`. Each is drawn only when the farm turns it on: `GET
 * /v1/auth/options` is public, and an API that does not know it offers nothing. The token travels in
 * the FRAGMENT, so no server or proxy logs it, and it is taken out of the address bar and the
 * history the moment the page reads it.
 */

state.signinOptions = { signup: 'off', passwordReset: false };

/** Read a mailed link off the address once, and remove it from the address bar and history. */
export function takeAccountLink(hash = location.hash) {
  const m = /^#(reset|verify|invite)=([A-Za-z0-9_-]{20,100})$/.exec(hash || '');
  if (!m) return null;
  try { history.replaceState(null, '', location.pathname + location.search); } catch { /* still works */ }
  return { kind: m[1], token: m[2] };
}

export async function loadSigninOptions() {
  try {
    const o = await api('/v1/auth/options');
    if (o && typeof o === 'object') state.signinOptions = { signup: o.signup || 'off', passwordReset: Boolean(o.passwordReset) };
  } catch { /* an API without self-serve: nothing is offered */ }
  paintSigninOptions();
}

export function paintSigninOptions() {
  const o = state.signinOptions;
  $('si-forgot').hidden = !o.passwordReset;
  // `invite` has no button: the invitation's own link opens the form.
  $('si-signup').hidden = o.signup !== 'open';
  $('si-account').hidden = $('si-forgot').hidden && $('si-signup').hidden;
}

function accountField(label, input, hint) {
  return h('label', { class: 'stack tight' },
    h('span', { class: 'micro', text: label }), input,
    hint ? h('span', { class: 'caption', text: hint }) : null);
}

/** Back to the sign-in form with the address filled in, and a word about what just happened. */
function backToSignin(email, title, message) {
  closeOverlays();
  if (email) $('email').value = email;
  openSigninOverlay('signin');
  if (title) toast(title, message || '', 'ok');
}

export function forgotPasswordDialog() {
  openSigninOverlay(null);
  const email = h('input', { class: 'input', id: 'forgot-email', type: 'email', autocomplete: 'username', value: $('email').value.trim() });
  formDialog({
    title: 'Reset your password',
    lead: 'If this address has an account, we will mail it a link to choose a new password. The link works once, for 30 minutes.',
    fields: [accountField('Email', email)],
    submit: 'Send the link',
    onSubmit: async () => {
      if (!email.value.trim()) throw new Error('Enter your email address.');
      const out = await api('/v1/auth/password/forgot', { method: 'POST', body: { email: email.value.trim() } });
      backToSignin(email.value.trim(), 'Check your email', out?.message);
    },
  });
}

export function resetPasswordDialog(token) {
  openSigninOverlay(null);
  const pw = h('input', { class: 'input', id: 'reset-password', type: 'password', autocomplete: 'new-password', minlength: '12' });
  const again = h('input', { class: 'input', id: 'reset-again', type: 'password', autocomplete: 'new-password' });
  formDialog({
    title: 'Choose a new password',
    lead: 'Every place you are signed in will be signed out. Two-step sign-in, if it is on, stays on.',
    fields: [accountField('New password', pw, 'At least 12 characters.'), accountField('Again', again)],
    submit: 'Set the password',
    onSubmit: async () => {
      if (pw.value.length < 12) throw new Error('Use at least 12 characters.');
      if (pw.value !== again.value) throw new Error('The two passwords are not the same.');
      await api('/v1/auth/password/reset', { method: 'POST', body: { token, password: pw.value } });
      backToSignin('', 'Password changed', 'Sign in with the new one.');
    },
  });
}

export function signupDialog(invite) {
  openSigninOverlay(null);
  const email = h('input', { class: 'input', id: 'signup-email', type: 'email', autocomplete: 'username' });
  const pw = h('input', { class: 'input', id: 'signup-password', type: 'password', autocomplete: 'new-password', minlength: '12' });
  const org = h('input', { class: 'input', id: 'signup-org', maxlength: '80', placeholder: 'e.g. Acme QA' });
  formDialog({
    title: 'Create an account',
    lead: invite
      ? 'Use the address the invitation was sent to. You get an organisation of your own, and you own it.'
      : 'You get an organisation of your own, and you own it. We mail you a link to confirm the address before you can sign in.',
    fields: [
      accountField('Email', email),
      accountField('Password', pw, 'At least 12 characters.'),
      accountField('Organisation', org, 'Your team or company. You can invite people to it later.'),
    ],
    submit: 'Create the account',
    onSubmit: async () => {
      if (!email.value.trim()) throw new Error('Enter your email address.');
      if (pw.value.length < 12) throw new Error('Use a password of at least 12 characters.');
      if (!org.value.trim()) throw new Error('Name your organisation.');
      const out = await api('/v1/auth/signup', { method: 'POST', body: {
        email: email.value.trim(), password: pw.value, orgName: org.value.trim(), ...(invite ? { invite } : {}) } });
      backToSignin(email.value.trim(), out?.verified ? 'Your account is ready' : 'Check your email', out?.message);
    },
  });
}

/** A link from a mail, opened on a signed-out page. */
export async function openAccountLink(link) {
  if (!link) return;
  // The landing page's own invitation would open the sign-in form over this one.
  cancelSigninInvite();
  if (link.kind === 'reset') resetPasswordDialog(link.token);
  else if (link.kind === 'invite') signupDialog(link.token);
  else if (link.kind === 'verify') {
    try {
      const out = await api('/v1/auth/verify', { method: 'POST', body: { token: link.token } });
      backToSignin('', 'Address confirmed', out?.message || 'Sign in.');
    } catch (e) {
      showSignin(e.message);
    }
  }
}

$('si-forgot').addEventListener('click', () => forgotPasswordDialog());
$('si-signup').addEventListener('click', () => signupDialog(null));

/*
 * THE CI HUB URL IS NO LONGER ON THIS PAGE, and nothing is lost with it. The design has no slot for
 * it, and the console shows the same url in three places behind the sign-in — which is where it is
 * useful anyway, since the credential half of it is an API key you cannot get without a session.
 */

/**
 * The FARM UP pill, and the only network call this page makes before anyone signs in.
 *
 * `/health` is genuinely public. The four live stat cards the design puts beside it are not
 * possible without breaking the boundary that makes this page safe to serve to anyone, so they are
 * absent rather than faked.
 */
async function checkReach() {
  const paint = (ok) => {
    $('reach-pill').className = `si-reach${ok ? '' : ' bad'}`;
    $('reach-text').textContent = ok ? 'FARM REACHABLE' : 'FARM UNREACHABLE';
  };
  try { paint((await fetch('/health', { credentials: 'omit' })).ok); }
  catch { paint(false); }
}

/**
 * The running release, in the header.
 *
 * Deliberately fails quiet — an API too old to know `/v1/version` still serves a perfectly good
 * console, and a dash is a truthful answer to "which build is this?" when nothing said so.
 */
async function showBuild() {
  const el = $('build');
  try {
    const v = await api('/v1/version');
    el.textContent = v.short;
    el.title = [
      `commit ${v.sha}`,
      v.builtAt ? `built ${new Date(v.builtAt).toLocaleString()}` : 'built locally',
      `api up since ${new Date(v.startedAt).toLocaleString()}`,
      v.migration ? `schema ${v.migration}` : 'schema unknown',
    ].join('\n');
  } catch {
    el.textContent = '—';
    el.title = 'this API does not report a build';
  }
}

/* ---------------------------------------------------------------------------- boot */

async function boot() {
  const me = await api('/v1/auth/me');
  state.me = me;
  // Recovered here rather than kept only from login: the cookie survives a page reload and an
  // in-memory token does not, so without this every refresh would break the first unsafe request.
  if (me.csrfToken) state.csrf = me.csrfToken;

  $('signin').hidden = true;
  $('console').hidden = false;
  // After the console is shown, because `.main` has no layout until then and a listener bound to a
  // hidden element measures nothing.
  watchScrollShadow();
  $('who-email').textContent = me.user.email;
  $('who-avatar').textContent = (me.user.email || '?').slice(0, 1).toUpperCase();
  $('who-avatar').title = `${me.user.email} · ${me.org.name} · ${me.role}`;

  /**
   * WHICH ORG THIS IS, said out loud.
   *
   * Everything on every screen belongs to one tenant, and until now the only place that named it
   * was the avatar's tooltip. A person in two orgs sees their sessions and builds "disappear" when
   * the login picks the other one — which is what happened during the exploratory pass, for an hour,
   * to somebody who knew the system.
   *
   * The count is included ONLY when there is more than one, because "Acme" is the answer and
   * "Acme · 1 of 1" is noise. Where there are several it is the whole point.
   */
  const orgs = me.orgs || [];
  $('who-org').textContent = orgs.length > 1
    ? `${me.org.name} · 1 of ${orgs.length} orgs`
    : me.org.name;
  $('who-org').title = orgs.length > 1
    ? `You belong to ${orgs.length} organisations: ${orgs.map((o) => o.name).join(', ')}. `
      + 'Everything on this console belongs to the one named here. Sign out and back in to change it.'
    : `${me.role} of ${me.org.name}`;
  $('palette-kbd').textContent = navigator.platform?.startsWith('Mac') ? '⌘K' : 'Ctrl K';
  void showBuild();

  setRoute();
  // The org requires two-step sign-in and this person has not turned it on: the API refuses
  // everything else, so ask for nothing else and draw only the setup (ADR-0073).
  if (me.mfa?.enrollmentRequired) { render(); return; }
  await refreshAll();
  /**
   * BEFORE THE FIRST PAINT, not after it. A run URL is the one people paste to each other — "what
   * happened on 4471" — and a device URL is the one an operator is sent when something is wrong;
   * both render their own empty state if nothing has fetched yet, and an empty state that resolves
   * a moment later reads as "there is nothing here" for exactly as long as somebody is looking at
   * it. `hashchange` does not fire on load, so this is the only chance.
   */
  await loadForRoute();
  render();
  startPoll();
  startTick();
  // A reload of a bring-up URL has to rejoin the session it names. `hashchange` does not fire on
  // load, so without this the checklist renders from nothing and the viewer is never opened — and
  // the person is left staring at a screen that will never advance while their device sits
  // allocated behind it.
  if (state.route.name === 'launching') void watchBringup(state.route.id);
}

// The chrome's icons, before anything else draws — the nav is in the static markup, so its glyph
// slots are empty until this runs.
paintNavIcons();

// Restore the sidebar width before first paint so it does not flash open then collapse.
try {
  const nav = localStorage.getItem('mf-nav');
  if (nav === 'icons') root.dataset.nav = 'icons';
} catch { /* private mode */ }

/**
 * And the theme, for the same reason and more urgently: `index.html` ships `data-theme="dark"` so
 * that a page with no JavaScript yet is not a white flash, and this is the first chance to correct
 * it for somebody whose choice — or whose OS — says otherwise.
 */
applyTheme(themeChoice());
try {
  const d = localStorage.getItem('mf-density');
  if (d === 'compact' || d === 'airy') root.dataset.density = d;
  if (localStorage.getItem('mf-liveness') === 'still') root.dataset.liveness = 'still';
} catch { /* private mode */ }
setNavToggleIcon(root.dataset.nav === 'icons');

/* ---------------------------------------------------------------- the sign-in screen, wired */

/**
 * Every overlay change the PERSON makes also cancels the pending invitation.
 *
 * Whichever they did, the invitation has nothing left to offer: they either opened the form
 * themselves, or they opened the pricing note and are reading, or they closed something and want
 * the page. A modal that arrives anyway, seconds later, is the screen ignoring all three.
 */
function userOverlay(which) {
  cancelSigninInvite();
  openSigninOverlay(which);
}

$('signin-open').addEventListener('click', () => userOverlay(
  $('si-modal-layer').hidden ? 'signin' : null));
$('pricing-btn').addEventListener('click', () => userOverlay(
  $('si-pop').hidden ? 'pricing' : null));
$('si-close').addEventListener('click', () => userOverlay(null));
$('si-pop-close').addEventListener('click', () => userOverlay(null));
$('si-scrim').addEventListener('click', () => userOverlay(null));
// On `window`, as the artifact binds it, so it works whether focus is in the modal, in the popover,
// or on the surface behind them. Guarded on the sign-in page being visible: the console behind it
// has its own Escape handling for palettes and dialogs.
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('signin').hidden) userOverlay(null);
});

/**
 * The host, said out loud in the modal.
 *
 * The artifact hard-codes `farm.mfarm.dev`, which is true of exactly one deployment. This is
 * self-hosted software: on somebody's laptop it is `localhost:3000` and on their LAN it is a
 * hostname we have never seen. Printing the design's string on their farm would be the console
 * telling them a confident lie about which machine they are signing in to.
 */
$('si-host').textContent = location.host;

/**
 * The pipeline figure: request -> build -> install -> execute -> ship -> live.
 *
 * DECORATIVE, and the markup marks it `aria-hidden`. Every string in it is illustrative — the
 * artifact's own footer says so — and this page is served to anonymous visitors who are entitled to
 * none of the farm's real state. The one live reading on this screen is the FARM REACHABLE pill,
 * which is driven by the genuinely-public `/health`.
 *
 * Built here rather than written into index.html because it is ninety-odd elements of pure
 * decoration, and inlining it would bury this page's two pieces of real content — the heading and
 * the form — in a screenful of divs.
 *
 * `h()` writes styles through CSSOM, which is what lets the per-device geometry be set at all: the
 * CSP is `style-src 'self'` with no `'unsafe-inline'`, so a `style` ATTRIBUTE computes to nothing.
 */
function renderSigninDiagram() {
  const node = (dot, label, meta, extra) => h('div', { class: `si-node ${extra}` },
    h('div', { class: `si-dot ${dot}` }),
    h('div', { class: 'si-node-label', text: label }),
    meta);

  const phone = (kind, label, meta, chrome, parts) => h('div', { class: `si-dev si-dev-${kind}` },
    h('div', { class: `si-body si-body-${kind}` },
      h('div', { class: 'si-shell' }),
      kind === 'virtual' ? null : h('div', { class: 'si-inner' }),
      h('div', { class: 'si-screen' }, h('div', { class: 'si-scan' }), ...chrome),
      ...parts,
      h('div', { class: 'si-tile', text: 'A' }),
      h('div', { class: 'si-ripple' }),
      h('div', { class: 'si-ripple si-ripple-2' })),
    h('div', { class: 'si-dev-label', text: label }),
    h('div', { class: 'si-dev-meta', text: meta }));

  const sideBtn = (o) => h('div', { class: 'si-part si-btn-side', style: o });
  const statusbar = (extra) => h('div', { class: 'si-status' },
    h('span', { class: 'si-clock', text: '9:41' }), extra);

  // Labels say what the farm has (2026-12-25): no iOS device exists, and no device is built to a
  // spec. The notched drawing is a phone an agent shares; the other two are the virtual models and
  // the settings a session may ask for (`mfarm:deviceSettings`).
  const ios = phone('ios', 'PHYSICAL', 'Android · shared by an agent', [
    statusbar(h('span', { class: 'si-batt-mini' }, h('span', { class: 'si-batt-box' }))),
    h('div', { class: 'si-homebar' }),
  ], [
    h('div', { class: 'si-part si-notch' }),
    sideBtn({ left: '-1.5px', top: '22%', height: '6.8%' }),
    sideBtn({ left: '-1.5px', top: '33%', height: '11%' }),
    sideBtn({ right: '-1.5px', top: '29.6%', height: '14.4%' }),
  ]);

  const android = phone('android', 'VIRTUAL', 'MFARM X1 Pro · Cuttlefish', [
    statusbar(h('span', { class: 'si-batt-box' })),
    h('div', { class: 'si-navbar' },
      h('span', { class: 'si-nav-square' }),
      h('span', { class: 'si-nav-circle' }),
      h('span', { class: 'si-nav-tri' })),
  ], [
    h('div', { class: 'si-part si-lens' }),
    sideBtn({ right: '-1.5px', top: '25.4%', height: '7.1%' }),
    sideBtn({ right: '-1.5px', top: '35.7%', height: '11.9%' }),
  ]);

  const virtual = phone('virtual', 'SETTINGS', 'font · theme · language', [],
    [h('div', { class: 'si-custom', text: 'PER RUN' })]);

  $('si-diagram').replaceChildren(h('div', { class: 'si-track' },
    node('si-dot-req', 'ORG SUITE',
      h('div', { class: 'si-node-meta' },
        document.createTextNode('POST /session'), h('br'), document.createTextNode('3 devices')),
      'si-node-src'),

    h('div', { class: 'si-wire si-wire-in' }, h('div', { class: 'si-packet' })),

    h('div', { class: 'si-stage' },
      h('div', { class: 'si-devices' }, ios, android, virtual),
      h('div', { class: 'si-meterrow' },
        h('div', { class: 'si-meter' }, h('div', { class: 'si-meter-fill' })),
        h('div', { class: 'si-passed' },
          h('span', { class: 'si-passed-mark' }, icon('check', 9)),
          h('span', { class: 'si-passed-text', text: '142 PASSED · 3 DEVICES' })))),

    h('div', { class: 'si-wire si-wire-out' },
      h('div', { class: 'si-release' },
        h('span', { class: 'si-release-dot' }),
        h('span', { class: 'si-release-text', text: 'release' }))),

    node('si-dot-prod', 'PROD',
      h('div', { class: 'si-node-meta si-node-meta-tight', text: 'promoted' }), 'si-node-prod'),

    h('div', { class: 'si-stub' }),

    node('si-dot-market', 'MARKET',
      h('div', { class: 'si-livepill' },
        h('span', { class: 'si-livepill-dot' }),
        h('span', { class: 'si-livepill-text', text: 'LIVE FOR USERS' })), 'si-node-market')));

  // Label and the point in the 18s loop it lights at, from the artifact; 02 said BUILD DEVICES, and nothing is built.
  const steps = [['01 REQUEST', '0s'], ['02 ALLOCATE', '2.1s'], ['03 INSTALL', '6s'],
    ['04 EXECUTE · METERED', '8s'], ['05 SHIP', '11.9s'], ['06 LIVE', '15.3s']];
  const out = [h('span', { class: 'si-steps-lead', text: 'METERED WHILE RUNNING' })];
  for (const [text, delay] of steps) {
    out.push(h('span', { class: 'si-steps-rule' }));
    const el = h('span', { class: 'si-step', text });
    el.style.setProperty('--si-d', delay);
    out.push(el);
  }
  $('si-steps').replaceChildren(...out);
}

renderSigninDiagram();

checkReach();
loadSigninOptions();
{
  // Taken before boot, so a mailed token is off the address bar however boot ends.
  const accountLink = takeAccountLink();
  boot().catch(() => { showSignin(); openAccountLink(accountLink); });
}
