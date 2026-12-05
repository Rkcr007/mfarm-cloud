/**
 * A DOM small enough to render the console into, and nothing more.
 *
 * WHY NOT jsdom. The console is 3,000 lines of plain browser JavaScript served with no build step,
 * and the thing worth testing about it is narrow: does each screen build a tree, or does it throw?
 * That needs `createElement` and a place to put children — not layout, not CSSOM, not a parser. A
 * full DOM would be a dependency, a version to keep current, and a much larger surface to be
 * surprised by, in exchange for fidelity this test does not use.
 *
 * WHAT IT IS NOT. It does not lay out, measure, or match selectors (one exact data attribute aside,
 * see `querySelector`). `querySelector` otherwise answers a fresh detached element and
 * `getBoundingClientRect` answers zeroes, so anything that depends on geometry is outside what this
 * can check. It is a shim for building trees, and the test says so.
 *
 * `getElementById` MINTS elements on demand rather than being handed a list of ids. The console
 * reaches for around twenty by id at module scope, and a hard-coded list would be a second place to
 * update every time someone adds one — which is exactly the kind of maintenance that makes a test
 * get deleted.
 */

class ShimNode {
  children: ShimNode[] = [];
  parentElement: ShimNode | null = null;
  textContent = '';

  /**
   * STRINGIFIES `null` THE WAY A BROWSER DOES, rather than skipping it.
   *
   * This used to skip null, undefined and false — copying what the console's own `add()` helper
   * does. That made the shim MORE FORGIVING THAN THE DOM, and hid a real bug: `replaceChildren`
   * and `append` are native methods that convert whatever they are given with `String()`, so
   * `replaceChildren(cond ? btn : null)` appends the literal text "null". Every session on an
   * unprofiled device drew `null` under the device toolbar for exactly this reason, and the suite
   * could not see it because the shim quietly dropped the null that a browser would have rendered.
   *
   * Second time this shape has cost something — see the indexed-style guard on `makeStyle` below.
   * A shim that is kinder than the platform does not fail safe; it fails silent.
   *
   * `add()` is unaffected: it filters before it ever calls this.
   */
  append(...kids: unknown[]): void {
    for (const k of kids.flat(9)) {
      if (k instanceof ShimNode) { k.parentElement = this; this.children.push(k); }
      else this.children.push(new ShimText(String(k)));
    }
  }
  appendChild(k: ShimNode): ShimNode { this.append(k); return k; }
  replaceChildren(...kids: unknown[]): void { this.children = []; this.append(...kids); }
  remove(): void {
    const p = this.parentElement;
    if (p) p.children = p.children.filter((c) => c !== this);
  }
  get firstElementChild(): ShimNode | null {
    return this.children.find((c) => c instanceof ShimElement) ?? null;
  }
  /**
   * Answers with a fresh detached element rather than null.
   *
   * This shim does not match selectors — it has no engine and does not want one. The choice is
   * therefore between answering null and answering something harmless, and null loses: the console
   * chains on these (`$('reach-pill').querySelector('.dot').className = …`), so null turns a lookup
   * this shim cannot perform into a TypeError that reads like a bug in the console.
   *
   * THE COST, stated plainly: "no such element" is not a state this shim can represent, so a test
   * must not assert on one. Everything here checks that a screen BUILDS, which never depends on it.
   *
   * ONE EXCEPTION, matched for real: an exact data attribute, `[data-toast-key="…"]` (#345). A keyed
   * toast replaces its predecessor with `box.querySelector(…)?.remove()`, and against a fresh
   * detached element that line removed nothing and still passed — so "the outcome replaces the
   * queued toast" could not fail here. It answers null when nothing matches, as a browser does;
   * the console only ever reaches for one through `?.`. Anything else still gets the fresh element.
   */
  querySelector(sel?: string): ShimElement | null {
    const m = /^\[data-([a-z0-9-]+)="([^"]*)"\]$/.exec(sel ?? '');
    if (!m) return new ShimElement('div');
    const key = m[1].replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    const walk = (n: ShimNode): ShimElement | null => {
      for (const c of n.children) {
        if (c instanceof ShimElement && c.dataset[key] === m[2]) return c;
        const deeper = walk(c);
        if (deeper) return deeper;
      }
      return null;
    };
    return walk(this);
  }
  querySelectorAll(): ShimNode[] { return []; }
  closest(): null { return null; }

  /**
   * LISTENERS ARE KEPT, and until 2026-09-12 they were thrown away.
   *
   * `addEventListener` was `(): void {}`, so every handler `h()` bound went straight into the bin.
   * That made a whole class of defect invisible to this suite by construction: **a control wired to
   * nothing renders identically to a control that works**. A test could assert a Share button was
   * on the page, and a version whose `onclick` was `() => {}` passed it — which is one reason every
   * console defect in this repo has been found by opening a browser rather than by the suite.
   *
   * Recording them is also simply CLOSER TO THE PLATFORM, which is the rule this file already
   * learned twice: a shim that is kinder than the browser does not fail safe, it fails silent (see
   * `append` above, and `makeStyle` below).
   */
  listeners: Record<string, Array<(ev: unknown) => unknown>> = {};

  addEventListener(type: string, fn: (ev: unknown) => unknown): void {
    if (typeof fn !== 'function') return;
    (this.listeners[type] ||= []).push(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => unknown): void {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }

  /**
   * Fire a type's handlers. NOT a DOM dispatch — there is no bubbling, no capture and no default
   * action, because this shim has no tree semantics to propagate through and inventing some would
   * be exactly the kindness the note above warns against. It presses the element, nothing more.
   *
   * Returns how many handlers ran, so a test can tell "the button did nothing" from "the button
   * did nothing I could see" — the distinction that makes this worth having at all.
   */
  dispatch(type: string, ev: unknown = { type, target: this, preventDefault() {}, stopPropagation() {} }): number {
    const fns = this.listeners[type] || [];
    for (const fn of fns) fn(ev);
    return fns.length;
  }

  /** The one shorthand worth having: `click()` is what a test is nearly always reaching for. */
  click(): number { return this.dispatch('click'); }

  focus(): void {}
  blur(): void {}
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
}

/**
 * A style object that refuses an INDEXED write, the way a real `CSSStyleDeclaration` does.
 *
 * WHY THIS IS NOT A PLAIN OBJECT. `h()` writes styles as `Object.assign(n.style, v)`, so passing a
 * STRING instead of an object spreads its characters across the keys `0`, `1`, `2`… A plain object
 * accepts that silently and the test passes; a browser throws `Failed to set an indexed property`
 * and the whole render dies. That exact bug shipped — the cockpit threw on every session in
 * production while the suite stayed green — so the shim now models the one CSSOM behaviour that
 * distinguishes the two.
 *
 * Deliberately narrow: this is not CSSOM support, it is a single guard against a mistake the shim
 * was previously blind to. Everything else about `style` is still a bag of properties.
 */
function makeStyle(): Record<string, unknown> {
  const decl: Record<string, unknown> = {
    setProperty(this: Record<string, unknown>, k: string, v: string) { this[k] = v; },
    getPropertyValue(this: Record<string, unknown>, k: string) { return (this[k] as string) ?? ''; },
    removeProperty(this: Record<string, unknown>, k: string) { delete this[k]; },
  };
  return new Proxy(decl, {
    set(target, key, value) {
      if (typeof key === 'string' && /^\d+$/.test(key)) {
        throw new TypeError(
          `Failed to set an indexed property [${key}] on 'CSSStyleDeclaration': `
          + 'Indexed property setter is not supported. '
          + 'A style was written as a string; h() requires an object.',
        );
      }
      target[key as string] = value;
      return true;
    },
  });
}

class ShimText extends ShimNode {
  constructor(text: string) { super(); this.textContent = text; }
}

class ShimElement extends ShimNode {
  tagName: string;
  id = '';
  className = '';
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  /**
   * Plain properties AND `setProperty`, because the console writes both: `n.style.width = …` for
   * ordinary declarations, and `setProperty('--dev-aspect', …)` for the custom properties the
   * device frame is sized with — a dashed name is not a valid JS identifier, so there is no other
   * way to set one.
   */
  readonly style: Record<string, unknown> = makeStyle();
  readonly dataset: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly classList = {
    add: (...c: string[]) => { this.className = [...new Set([...this.className.split(' '), ...c])].join(' ').trim(); },
    remove: (...c: string[]) => { this.className = this.className.split(' ').filter((x) => !c.includes(x)).join(' '); },
    contains: (c: string) => this.className.split(' ').includes(c),
    // As the browser's (#364): a no-op here made every `toggle(c, force)` in the console invisible.
    toggle: (c: string, force?: boolean) => {
      const on = force ?? !this.classList.contains(c);
      if (on) this.classList.add(c); else this.classList.remove(c);
      return on;
    },
  };

  constructor(tagName: string) { super(); this.tagName = tagName.toUpperCase(); }
  setAttribute(k: string, v: string): void { this.attrs.set(k, v); }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string): void { this.attrs.delete(k); }
  get isContentEditable(): boolean { return false; }
}

/**
 * Count every element in a tree.
 *
 * Takes an ARRAY as readily as a node, because that is what a screen returns — `screenDevices()`
 * hands back `[pageHead(...), card(...)]` and the console's `add()` flattens it on the way in.
 * Counting only single nodes reported zero for every screen in the suite, which looked exactly like
 * the bug this file was written to catch.
 */
export function countElements(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((n: number, k) => n + countElements(k), 0);
  if (!(node instanceof ShimNode)) return 0;
  let n = node instanceof ShimElement ? 1 : 0;
  for (const c of node.children) n += countElements(c);
  return n;
}

/**
 * Every class name in a tree.
 *
 * The shim deliberately does not match selectors, so this is how a test asks "was this element
 * drawn". Used for the parts of the device panel that carry no text at all — a punch-hole and a side
 * button are pure geometry, and `textOf` sees nothing of either.
 */
/**
 * The first element carrying a class, depth-first. Null when there is none.
 *
 * `classesOf` answers "was this drawn at all", which is the right question for most of these tests
 * and the wrong one whenever an element is built unconditionally and toggled with `hidden` — the
 * frame's punch-hole is exactly that. "The element exists" and "this device has a camera" are two
 * different facts, and only a handle on the node can tell them apart.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function findByClass(node: unknown, cls: string): any {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findByClass(n, cls);
      if (hit) return hit;
    }
    return null;
  }
  if (!(node instanceof ShimElement)) return null;
  if (typeof node.className === 'string' && node.className.split(/\s+/).includes(cls)) return node;
  for (const child of node.children) {
    const hit = findByClass(child, cls);
    if (hit) return hit;
  }
  return null;
}

/**
 * Find a rendered control by the text it carries, so a test can PRESS it.
 *
 * `findByClass` locates a thing by how it is styled; this locates it the way a person does. That
 * matters for the same reason `dispatch` exists: asserting a button is on the page and asserting
 * the page does something when it is pressed are different claims, and only the second one catches
 * a control wired to nothing.
 *
 * Matches a node whose own text CONTAINS `text`, deepest-last so a button inside a row is preferred
 * over the row — the narrowest thing carrying the label is nearly always the control.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function findByText(node: unknown, text: string, tag = 'button'): any {
  const hits: ShimElement[] = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!(n instanceof ShimElement)) return;
    if (n.tagName === tag.toUpperCase() && textOf(n).includes(text)) hits.push(n);
    n.children.forEach(walk);
  };
  walk(node);
  return hits[hits.length - 1] ?? null;
}

/** Every control `findByText` would choose among, in document order — for a list of rows each with its own button. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function findAllByText(node: unknown, text: string, tag = 'button'): any[] {
  const hits: ShimElement[] = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!(n instanceof ShimElement)) return;
    if (n.tagName === tag.toUpperCase() && textOf(n).trim() === text) hits.push(n);
    n.children.forEach(walk);
  };
  walk(node);
  return hits;
}

export function classesOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(classesOf);
  if (!(node instanceof ShimNode)) return [];
  const own = node instanceof ShimElement && typeof node.className === 'string'
    ? node.className.split(/\s+/).filter(Boolean)
    : [];
  return [...own, ...node.children.flatMap(classesOf)];
}

/** Every bit of text in a tree, joined — enough to assert a screen said the thing it should. */
export function textOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (!(node instanceof ShimNode)) return '';
  if (node instanceof ShimText) return node.textContent;
  return [node.textContent, ...node.children.map(textOf)].join(' ');
}

/**
 * Install the shim on `globalThis`.
 *
 * Called before `console.js` is imported, because that module touches `document` while it is being
 * evaluated — it reads `document.documentElement` and binds listeners at the top level.
 */
export function installDom(): void {
  const byId = new Map<string, ShimElement>();
  const make = (tag: string) => new ShimElement(tag);

  const document = {
    documentElement: make('html'),
    body: make('body'),
    createElement: make,
    createElementNS: (_ns: string, tag: string) => make(tag),
    createTextNode: (t: string) => new ShimText(t),
    getElementById: (id: string) => {
      let el = byId.get(id);
      if (!el) { el = make('div'); el.id = id; byId.set(id, el); }
      return el;
    },
    querySelector: () => make('div'),
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    hidden: false,
    activeElement: null as ShimElement | null,
  };

  /**
   * `defineProperty`, not assignment. Node defines some of these itself — `navigator` is a
   * getter-only property on `globalThis` since Node 21 — and a plain assignment throws
   * "Cannot set property navigator of #<Object> which has only a getter", which took out the whole
   * file the first time this ran.
   */
  const g = globalThis as Record<string, unknown>;
  const set = (name: string, value: unknown) =>
    Object.defineProperty(g, name, { value, writable: true, configurable: true });

  const location = { hash: '', host: 'farm.test', origin: 'https://farm.test', href: 'https://farm.test/' };

  set('document', document);
  set('Node', ShimNode);
  set('HTMLElement', ShimElement);
  set('DOMParser', class { parseFromString() { throw new Error('The shim does not parse XML.'); } });
  set('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} });
  set('location', location);
  // `replaceState` moves the address without a navigation — the AI list's filters live in it
  // (2026-09-27). Only the hash matters to the console, so only the hash is kept.
  set('history', {
    replaceState: (_s: unknown, _t: string, url: string) => { location.hash = String(url).replace(/^[^#]*/, ''); },
    back: () => {},
  });
  set('navigator', { clipboard: { writeText: async () => {} } });
  // The console boots on import: it calls the API, then polls and ticks. A rejecting `fetch` sends
  // it down its own "not signed in" path, which is a legitimate state and needs no server.
  set('fetch', async () => { throw new Error('offline in tests'); });
  set('WebSocket', class { static OPEN = 1; close() {} send() {} addEventListener() {} });
  set('RTCPeerConnection', class { close() {} addEventListener() {} });
  set('window', { addEventListener: () => {}, removeEventListener: () => {}, location });
}
