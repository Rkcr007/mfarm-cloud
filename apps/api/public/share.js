/**
 * The share page (migration 051) — one failure, shown to somebody with no account here.
 *
 * WHAT THIS FILE IS NOT. It is not the console: it boots no application, holds no state beyond one
 * fetch, opens no socket, and has no router. Every byte it renders comes from a single
 * `GET /v1/shares/<token>` whose payload was decided field by field in `routes/shares.ts` — so the
 * rule for changing this file is that it may only ever render LESS than that payload, never reach
 * for more. There is nothing else to reach for: the endpoint is the whole surface.
 *
 * THE TOKEN COMES OUT OF THE PATH AND STAYS THERE. It is never put in a query string, never logged,
 * never written into the document, and the page's `referrer-policy: no-referrer` keeps it out of
 * any onward request. The one place it appears is the `fetch` URL.
 *
 * `deviceName` IS IMPORTED RATHER THAN REIMPLEMENTED. A share that called an X1 Pro something the
 * console does not call it would be a second opinion about the product's own hardware, and the
 * failure mode is silent: a profile added to `profiles.js` would appear correctly in the console
 * and as a raw model string here, for as long as it took somebody to notice.
 */
import { deviceName } from '/profiles.js';

const root = document.getElementById('root');

/* ---------------------------------------------------------------- tiny dom helper */

/**
 * The console's `h`, cut down to what one page needs.
 *
 * NO `style` KEY, and that is not an omission. This page ships `style-src 'self'` with no
 * `'unsafe-inline'`, which kills the style ATTRIBUTE silently — it parses, computes to nothing, and
 * leaves an element with the spacing simply missing and no error anywhere. Every rule this page
 * needs is a class in `share.css`. The console's own `h()` solves the same problem by writing
 * through CSSOM; this page has nothing that changes at runtime, so it does not need to.
 *
 * `text` is assigned as a TEXT NODE, never as innerHTML, and that is the whole XSS story for this
 * page: every string it renders — a test name, a stack trace, a device model, a WebDriver path —
 * was written by a tenant's suite and arrives here unexamined. The CSP would stop an injected
 * script from running anyway; this stops it from being parsed as markup in the first place, which
 * is the lock that does not depend on a header surviving a proxy.
 */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') el.append(document.createTextNode(String(v)));
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  }
  return el;
}

const show = (...nodes) => {
  root.replaceChildren(...nodes.flat().filter(Boolean));
  root.setAttribute('aria-busy', 'false');
};

/* ---------------------------------------------------------------- theme */

/**
 * THE VISITOR'S OWN PREFERENCE WINS, which is the opposite of the console's default.
 *
 * The console ships `data-theme="dark"` because it is a tool somebody chose to open and returns to
 * all day. A share is opened once, by somebody who has never seen this product, wherever they
 * happen to be — so the honest default is their operating system's, and the toggle is there for the
 * case where it is wrong. Nothing is persisted: a page visited once has no preferences to remember,
 * and `localStorage` on a link shared into a channel would be state about a stranger.
 */
function initTheme() {
  const dark = !window.matchMedia || window.matchMedia('(prefers-color-scheme: dark)').matches;
  apply(dark ? 'dark' : 'light');
  document.getElementById('theme').addEventListener('click', () =>
    apply(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));

  function apply(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    // The button names where it GOES, not where it is — a control labelled with the current state
    // reads as a status display and gets pressed by accident.
    document.getElementById('theme-label').textContent = theme === 'dark' ? 'Light' : 'Dark';
  }
}

/* ---------------------------------------------------------------- formatting */

const pad = (n) => String(n).padStart(2, '0');

/** An absolute instant, in the READER's timezone — they are in a different one often enough that a
 *  UTC stamp with no zone would be quietly misread, and a relative "3 hours ago" is useless on a
 *  link opened next Tuesday. */
function when(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  return `${d.getDate()} ${month} ${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** How long the test took, in the unit a person would say it in. */
function took(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1000)}s`;
}

const STATUS_TONE = { failed: 'bad', passed: 'ok', skipped: 'warn' };

/* ---------------------------------------------------------------- the states */

/**
 * ONE PAGE FOR EVERY WAY A LINK CAN BE DEAD — unknown, malformed, revoked, expired — because the
 * API deliberately cannot tell them apart and this page must not appear to. Saying "this link was
 * withdrawn" would confirm to the holder of a withdrawn link that they once held a real one, which
 * is exactly the fact revocation is trying to take back.
 *
 * IN PROSE, not as a framework 404. The person reading this is usually a colleague opening a link
 * from a channel three weeks later, and "Ask whoever sent it for a new one" is the sentence that
 * actually ends their problem.
 */
function renderGone() {
  show(h('div', { class: 'sh-gone' },
    h('h1', { text: 'This link is no longer live' }),
    h('p', { class: 'sh-caption', text:
      'Shared results expire, and whoever created this one can withdraw it at any time. '
      + 'Ask them for a new link.' }),
  ));
}

function renderBroken(detail) {
  show(h('div', { class: 'sh-gone' },
    h('h1', { text: 'This result could not be loaded' }),
    h('p', { class: 'sh-caption', text:
      'Something went wrong reaching the farm that holds it, which is different from the link being '
      + 'expired — trying again in a moment is worth it.' }),
    detail ? h('p', { class: 'sh-caption', text: detail }) : null,
  ));
}

/* ---------------------------------------------------------------- the result */

function verdictCard(d) {
  const tone = STATUS_TONE[d.test.status] || '';
  const name = d.device ? deviceName(d.device) : null;

  /**
   * THE IDENTITY STRIP, and every part of it is omitted rather than faked when absent.
   *
   * A share whose device row has been deleted, or whose result carried no duration, must not render
   * "unknown device" or "0 ms" — those are assertions. `filter(Boolean)` is the whole rule.
   */
  const ident = [
    name,
    d.device ? `${d.device.platform} ${d.device.osVersion}` : null,
    d.session.region,
    took(d.test.durationMs),
  ].filter(Boolean).join(' · ');

  return h('div', { class: 'sh-card' },
    h('div', { class: 'sh-verdict' },
      h('div', { class: 'sh-row' },
        h('span', { class: `sh-pill ${tone}` }, h('span', { class: 'dot' }), h('span', { text: d.test.status })),
        // The suite's OWN classification of why it failed, where it sent one (migration 042).
        // Absent is never rendered as "the product's fault" — it is rendered as nothing.
        d.test.failureClass
          ? h('span', { class: 'sh-pill', text: d.test.failureClass.replace(/-/g, ' ') })
          : null,
      ),
      h('h1', { class: 'sh-testname', text: d.test.name || 'unnamed test' }),
      ident ? h('p', { class: 'sh-ident', text: ident }) : null,
      // What the phone was set to for this session (ADR-0064 §5), in the server's own words.
      d.session.deviceSettingsText ? h('p', { class: 'sh-ident', text: `Set up as: ${d.session.deviceSettingsText}` }) : null,
    ),
    h('p', { class: 'sh-caption', text: [
      `Reported ${when(d.test.reportedAt)}`,
      // The run's readable name (migration 048), never its uuid. This is the only place the
      // recipient learns the failure came out of a CI run at all.
      d.run ? `on ${d.run.name || d.run.externalId}` : null,
    ].filter(Boolean).join(' ') }),
  );
}

function stackCard(d) {
  if (!d.test.failure) {
    return h('div', { class: 'sh-card' },
      h('div', { class: 'sh-card-head' }, h('span', { class: 'sh-card-title', text: 'Failure' })),
      h('p', { class: 'sh-caption', text: 'No message was reported with this result.' }));
  }

  const copy = h('button', {
    class: 'sh-copy', type: 'button', text: 'Copy',
    on: {
      click: async (e) => {
        // `navigator.clipboard` is absent over plain http and in some embedded browsers. A button
        // that silently does nothing is worse than one that says so, and there is no toast on this
        // page to say it in — so the button itself is the message.
        try {
          await navigator.clipboard.writeText(d.test.failure);
          e.target.textContent = 'Copied';
        } catch {
          e.target.textContent = 'Press ⌘C';
        }
        setTimeout(() => { e.target.textContent = 'Copy'; }, 1600);
      },
    },
  });

  return h('div', { class: 'sh-card' },
    h('div', { class: 'sh-card-head' },
      h('span', { class: 'sh-card-title', text: 'Failure' }), copy),
    h('pre', { class: 'sh-stack', text: d.test.failure }),
  );
}

function screenshotCard(d, token) {
  if (!d.screenshot) return null;
  return h('div', { class: 'sh-card' },
    h('div', { class: 'sh-card-head' },
      h('span', { class: 'sh-card-title', text: 'The screen when it failed' })),
    h('img', {
      class: 'sh-shot',
      // Reached through the TOKEN, never through an artifact id — see the route's comment. The
      // token is already in this page's own URL, so putting it in an image src discloses nothing
      // the reader does not already hold.
      src: `/v1/shares/${encodeURIComponent(token)}/screenshot`,
      alt: 'The device screen at the moment this test failed',
      loading: 'lazy',
    }),
    h('p', { class: 'sh-caption sh-mt', text:
      'Captured when the suite reported the failure — up to a few seconds after the assertion, '
      + 'so the screen may have moved on. The steps below are what got it there.' }),
  );
}

/**
 * AN AI RUN, AS ITS RECIPIENT NEEDS IT (ADR-0043 C10): the task in plain words, the verdict, and
 * each step with the screen the agent saw — the thing a command table cannot say about an AI run.
 *
 * Typed values never reach this page (the API sends only their length). The screenshots are reached
 * through the token and a step number, like the failure screenshot above.
 */
const SHARE_REPLAY_STOP = {
  crash: 'the app had crashed', anr: 'the app was not responding', app_gone: 'the app was not running',
  other_app: 'another app was in front', keyboard: 'the keyboard was up', renamed: 'the element is there under another name',
  missing: 'the element was not on the screen', failed: 'the step did not work', refused: 'the policy refused the step',
  not_expected: 'the expected text was not on the screen',
};

function aiStepText(s) {
  const i = s.input || {};
  switch (s.tool) {
    case 'tap_element': return `Tapped element [${i.index}]`;
    case 'tap_point': return `Tapped at ${i.x}, ${i.y}`;
    case 'type_text': return `Typed ${i.typedLength ?? 0} character${i.typedLength === 1 ? '' : 's'} into a field${i.submit ? ' and pressed Enter' : ''}`;
    case 'scroll': return `Scrolled ${i.direction}`;
    case 'press_key': return `Pressed ${i.key}`;
    case 'launch_app': return `Opened ${i.app_id}`;
    case 'wait': return `Waited ${i.seconds}s`;
    case 'finish': return i.passed ? 'Concluded: passed' : 'Concluded: failed';
    // One try at a reported problem (E4.2): the answer only.
    case 'record_try': return `Tried to reproduce the report${i.happened === 'yes' ? ': it happened' : i.happened === 'no' ? ': it did not happen' : ''}`;
    // What was done to the phone before the first step (E4.5).
    case 'setup': return i.permissions ? `Set up: granted ${i.permissions.map((p) => String(p).replace('android.permission.', '')).join(', ')}`
      : i.file ? `Set up: put ${i.file} in Download` : i.deepLink ? `Set up: opened ${i.deepLink}` : i.test ? 'Set up: signed in with a saved test, no AI' : 'Set up';
    // Why the saved route stopped (E4.4): the kind only — the API sends no app text for it.
    case 'replay_stopped': return `The saved route stopped${Number.isInteger(i.step) ? ` at step ${i.step}` : ' at the end'}: ${SHARE_REPLAY_STOP[i.kind] || 'see the screen'}`;
    default: return s.tool ? s.tool : 'Planned the checkpoints';
  }
}

function aiRunCard(d, token) {
  const a = d.aiRun;
  if (!a) return null;
  return h('div', { class: 'sh-card' },
    h('div', { class: 'sh-card-head' },
      h('span', { class: 'sh-card-title', text: 'An AI run' }),
      h('span', { class: 'sh-caption', text: `${a.steps.length} step${a.steps.length === 1 ? '' : 's'} · ${a.profile === 'pro' ? 'Pro' : 'Flash'}` })),
    h('p', { class: 'sh-caption', text: 'This test was described in plain English, and an AI agent carried it out on a real device:' }),
    h('blockquote', { class: 'sh-ai-prompt', text: a.prompt }),
    a.summary ? h('p', { class: 'sh-mt' }, h('strong', { text: 'The agent concluded: ' }), a.summary) : null,
    a.evidence ? h('p', { class: 'sh-caption' }, 'On screen: ', a.evidence) : null,
    h('ol', { class: 'sh-ai-steps' }, a.steps.map((s) => h('li', { class: 'sh-ai-step' },
      h('div', { class: 'sh-ai-step-body' },
        h('strong', { text: `${s.n}. ${aiStepText(s)}` }),
        s.thought ? h('p', { class: 'sh-caption', text: s.thought }) : null,
        s.result && s.result !== 'ok' ? h('p', { class: 'sh-caption', text: s.result }) : null),
      s.screenshot
        ? h('img', {
            class: 'sh-ai-thumb', loading: 'lazy',
            src: `/v1/shares/${encodeURIComponent(token)}/ai-steps/${s.n}/screenshot`,
            alt: `The device screen the agent saw at step ${s.n}`,
          })
        : null,
    ))),
    h('p', { class: 'sh-caption sh-mt', text: 'Text the agent typed is not shown on this page — only how long it was.' }),
  );
}

function stepsCard(d) {
  const items = d.steps.items || [];
  const failed = items.filter((s) => s.failed).length;

  return h('div', { class: 'sh-card' },
    h('div', { class: 'sh-card-head' },
      h('span', { class: 'sh-card-title', text: 'Steps' }),
      h('span', { class: 'sh-caption', text:
        `${items.length}${d.steps.truncated ? '+' : ''} step${items.length === 1 ? '' : 's'}`
        + (failed ? `, ${failed} failed` : '') })),

    items.length
      ? h('div', { class: 'sh-tablewrap' }, h('table', { class: 'sh-table' },
          h('thead', null, h('tr', null,
            ['#', 'Command', 'Status', 'Took'].map((t) => h('th', { text: t })))),
          h('tbody', null, items.map((s) => h('tr', { class: s.failed ? 'failed' : null },
            h('td', { class: 'num', text: s.seq }),
            h('td', { class: 'path' },
              h('span', { class: 'sh-method', text: s.method }),
              h('span', { text: s.path })),
            // "sent, never answered" rather than an empty cell: a NULL status is the most alarming
            // thing that can happen to a session and an empty cell reads as ordinary.
            h('td', { text: s.status === null ? 'no answer' : s.status }),
            h('td', { class: 'num', text: took(s.durationMs) || '' }),
          )))))
      : h('p', { class: 'sh-caption', text:
          'No WebDriver commands were recorded in this test’s window — a session driven by '
          + 'hand, or one whose steps have passed their retention window, has none.' }),

    /**
     * THE TWO SENTENCES THAT MAKE THE TABLE HONEST, and neither is optional.
     *
     * The first says what the window IS, because a reader who knows the session ran eight scenarios
     * would otherwise wonder where the other seven went — and because a reader who does NOT know
     * that would otherwise assume this is the whole session.
     *
     * The second says what MFARM stores, because "you have my selectors and my test data" is the
     * first thing a person thinks when they are sent a step trace of their own suite by a stranger.
     */
    items.length
      ? h('p', { class: 'sh-caption sh-mt', text:
          'Only the commands between the previous test on this session and this one — the rest of '
          + 'the session is not part of this link.' })
      : null,
    h('p', { class: `sh-caption${items.length ? '' : ' sh-mt'}`, text:
      'MFARM records what each command WAS, never what it carried — selectors, test data and '
      + 'passwords live in the request body and are not stored.' }),
  );
}

/** mm:ss for a position in a recording. FLOOR, like the console's `clockText`, so this agrees with
 *  the `<video>` clock beside it — the browser truncates, and rounding once put a number one second
 *  off directly above the player. */
function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** Bytes, in the unit a person would say. */
function size(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The session recording, when the link carries one (ADR-0040).
 *
 * `<video controls>` IS THE PLAYER, for the reason the console gives: the browser's controls are
 * better than a reimplementation and none of them are this file's to keep working. What this adds is
 * the one thing the browser cannot know — where the test went red — and `failureAtSeconds` arrives
 * already computed by the API with the console's own arithmetic, so the two cannot disagree.
 *
 * `preload="metadata"`: somebody opening a link on a phone must not pull forty megabytes for a card
 * they may never scroll to. The route supports ranges, which is what lets the jump work unloaded.
 */
function recordingCard(d, token) {
  const rec = d.recording;
  if (!rec) return null;
  const at = typeof rec.failureAtSeconds === 'number' ? rec.failureAtSeconds : null;

  const video = h('video', {
    class: 'sh-video',
    src: `/v1/shares/${encodeURIComponent(token)}/recording`,
    controls: true,
    preload: 'metadata',
    playsinline: true,
  });

  const jump = at === null ? null : h('button', {
    class: 'sh-copy', type: 'button', text: `Watch from the failure (${clock(at)})`,
    on: {
      click: () => {
        // Seeking a video the reader cannot see looks exactly like a button that does nothing.
        video.scrollIntoView({ behavior: 'smooth', block: 'center' });
        if (typeof video.fastSeek === 'function') video.fastSeek(at); else video.currentTime = at;
        void video.play().catch(() => { /* autoplay policy; the scrubber has moved regardless */ });
      },
    },
  });

  return h('div', { class: 'sh-card' },
    h('div', { class: 'sh-card-head' },
      h('span', { class: 'sh-card-title', text: 'The recording' }), jump),
    video,
    rec.partial
      ? h('p', { class: 'sh-caption sh-mt', text:
          'This recording did not stop cleanly — it is what was on disk when the device went away, '
          + 'so it may end early.' })
      : null,
    h('p', { class: `sh-caption${rec.partial ? '' : ' sh-mt'}`, text: at === null
      ? 'This recording carries no start time, so the moment this test failed cannot be located in it.'
      : 'The jump lands a few seconds before the failure was reported, because the report arrives '
        + 'after the assertion. The recording covers the whole session, including any other test '
        + 'that ran on it.' }),
  );
}

/**
 * The device log, when the link carries one (ADR-0040) — a DOWNLOAD, not a viewer.
 *
 * Rendering a couple of megabytes of logcat into this page would make it the slowest thing a
 * recipient opens all week and add a log viewer to keep working. A link to the bytes is the whole
 * feature; whatever the reader already uses to read logs is better at it.
 */
function logCard(d, token) {
  if (!d.log) return null;
  const bytes = size(d.log.sizeBytes);
  return h('div', { class: 'sh-card' },
    h('div', { class: 'sh-card-head' },
      h('span', { class: 'sh-card-title', text: 'Device log' }),
      h('a', {
        class: 'sh-copy', href: `/v1/shares/${encodeURIComponent(token)}/logcat`,
        text: bytes ? `Download (${bytes})` : 'Download',
      })),
    h('p', { class: 'sh-caption', text:
      'The device’s log from the session that produced this result. Nobody reviewed it before it was '
      + 'shared, and apps sometimes log things that should not travel — treat it accordingly.' }),
  );
}

/**
 * What the link carries and what it does not, said on the page rather than only in the code.
 *
 * A RECIPIENT SHOULD NOT HAVE TO GUESS WHAT ELSE THEY WERE GIVEN, and neither should the person who
 * sent it. Since ADR-0040 the answer differs per link, so the sentence is built from the payload:
 * whatever is absent is named as absent, and a recording is said to be the whole session's.
 */
function footer(d) {
  const expires = when(d.share.expiresAt);
  const carried = [d.log ? 'the device log' : null, d.recording ? 'the session recording' : null].filter(Boolean);
  const absent = [d.log ? null : 'no device log', d.recording ? null : 'no recording'].filter(Boolean);
  return h('div', { class: 'sh-foot' },
    h('p', { class: 'sh-caption', text:
      `Shared from ${d.org.name}’s MFARM device farm`
      + (expires ? `. This link stops working on ${expires}.` : '.') }),
    h('p', { class: 'sh-caption', text: carried.length
      ? `It carries this one test result with ${carried.join(' and ')}`
        + (absent.length ? `, and ${absent.join(' and ')}` : '')
        + '. The steps are this test’s alone; no other test’s result or steps are part of it.'
      : 'It carries this one test result and nothing else — no device log, no recording, and no '
        + 'other test from the same session.' }),
  );
}

/* ---------------------------------------------------------------- boot */

async function main() {
  initTheme();

  /**
   * The token is the last path segment of `/s/<token>`, taken from `location` rather than handed in
   * by the server. That keeps the shell a static file — identical for every token, which is a
   * property `shares.test.ts` asserts — and it means the server never renders a token into HTML it
   * might later log.
   */
  const token = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '');
  if (!token) return renderGone();

  let res;
  try {
    res = await fetch(`/v1/shares/${encodeURIComponent(token)}`, {
      headers: { accept: 'application/json' },
      /**
       * `omit`, explicitly. A person who happens to ALSO be signed into this farm in another tab
       * must see exactly what a stranger sees — otherwise the page is tested by its author under
       * conditions no recipient will ever be in, and a route that quietly required a cookie would
       * look like it worked.
       */
      credentials: 'omit',
    });
  } catch (e) {
    return renderBroken(e && e.message);
  }

  // 404 is every way of being invalid: unknown, malformed, revoked, expired. One page for all of
  // them, on purpose — see `renderGone`.
  if (res.status === 404) return renderGone();
  if (!res.ok) return renderBroken(`The farm answered ${res.status}.`);

  let d;
  try {
    d = await res.json();
  } catch {
    return renderBroken('The farm sent something this page could not read.');
  }

  show(
    verdictCard(d),
    // An AI run first after the verdict: its steps ARE how it got there, in words a reader can follow.
    aiRunCard(d, token),
    // Ordered as a person reads a failure: what broke, what it looked like, how it got there.
    d.test.status === 'failed' ? stackCard(d) : null,
    screenshotCard(d, token),
    recordingCard(d, token),
    stepsCard(d),
    logCard(d, token),
    footer(d),
  );
}

void main();
