/**
 * NATIVE TEST RUNNERS (ADR-0080): Espresso through `am instrument`, Maestro from the device's host.
 *
 * What travels where:
 *  - the caller asks for a run on a live session (`POST /v1/sessions/:id/native-tests`), which is
 *    queued as an app action of kind `instrument` or `maestro` carrying `NativeTestParams`;
 *  - the worker runs it on the device and PARSES the output itself, here, into `NativeTestResult`s;
 *  - those ride back on the action's outcome and become ordinary `test_results` rows, so a native
 *    test lands in the same run, the same counts and the same flake history as a WebDriver one.
 *
 * Both parsers are pure and live here so the worker and the tests read one definition.
 */

export type NativeFramework = 'espresso' | 'maestro';

export interface EspressoParams {
  framework: 'espresso';
  /** `<package>/<class>`'s class half. Absent: the worker asks the device which runner the test APK declares. */
  runner?: string;
  /** AndroidJUnitRunner's own sharding: this device runs shard `shardIndex` of `numShards`. */
  numShards?: number;
  shardIndex?: number;
  /** `-e class`: a class, or `Class#method`, each. Absent: everything in the APK (or in this shard). */
  classes?: string[];
  timeoutSeconds: number;
}

export interface MaestroParams {
  framework: 'maestro';
  /** One flow, as YAML text. Its `appId` names the app, which must already be installed. */
  flow: string;
  timeoutSeconds: number;
}

export type NativeTestParams = EspressoParams | MaestroParams;

export interface NativeTestResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  failure?: string;
  durationMs?: number;
}

/** What one run produced: the tests, and, when the runner itself died, why. */
export interface NativeRunOutcome {
  tests: NativeTestResult[];
  /** The runner crashed or never started: a process crash, a missing runner, a flow that did not parse. */
  runError?: string;
}

export const NATIVE_TEST_LIMITS = {
  /** A flow is a text file a person wrote. 256 KB is a very long one. */
  flowBytes: 256 * 1024,
  maxShards: 50,
  maxClasses: 200,
  /** Default and ceiling for one run on one device. */
  defaultTimeoutSeconds: 30 * 60,
  maxTimeoutSeconds: 3 * 60 * 60,
  /** What the worker sends back per run; a suite larger than this is truncated and says so. */
  maxResults: 5000,
  failureChars: 8000,
} as const;

const JAVA_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const CLASS_FILTER = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*(#[A-Za-z_$][A-Za-z0-9_$]*)?$/;

/**
 * Validate a request body into params, or throw an Error whose message is the caller's 400. Every
 * value that reaches `am instrument` is argv, never a shell string, AND matches a Java-name pattern,
 * because a class filter is the one field a caller writes that the device's shell parses.
 */
export function parseNativeTestRequest(body: unknown): NativeTestParams & { testAppId?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('The body must be a JSON object.');
  const b = body as Record<string, unknown>;
  const known = new Set(['framework', 'testAppId', 'runner', 'numShards', 'shardIndex', 'classes', 'flow', 'timeoutSeconds']);
  for (const k of Object.keys(b)) if (!known.has(k)) throw new Error(`Unknown field "${k}".`);
  const timeoutSeconds = b.timeoutSeconds === undefined ? NATIVE_TEST_LIMITS.defaultTimeoutSeconds : b.timeoutSeconds;
  if (typeof timeoutSeconds !== 'number' || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 10
    || timeoutSeconds > NATIVE_TEST_LIMITS.maxTimeoutSeconds) {
    throw new Error(`timeoutSeconds must be a whole number from 10 to ${NATIVE_TEST_LIMITS.maxTimeoutSeconds}.`);
  }
  if (b.framework === 'espresso') {
    if (typeof b.testAppId !== 'string' || !/^[0-9a-f-]{36}$/i.test(b.testAppId)) {
      throw new Error('An Espresso run needs `testAppId`: the test APK, uploaded with `mfarm app upload`.');
    }
    if (b.flow !== undefined) throw new Error('`flow` is for Maestro; an Espresso run takes a test APK.');
    const out: EspressoParams & { testAppId: string } = { framework: 'espresso', testAppId: b.testAppId, timeoutSeconds };
    if (b.runner !== undefined) {
      if (typeof b.runner !== 'string' || !JAVA_NAME.test(b.runner) || b.runner.length > 300) {
        throw new Error('runner must be a class name, e.g. androidx.test.runner.AndroidJUnitRunner.');
      }
      out.runner = b.runner;
    }
    if (b.numShards !== undefined || b.shardIndex !== undefined) {
      const n = b.numShards, i = b.shardIndex;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > NATIVE_TEST_LIMITS.maxShards
        || typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= n) {
        throw new Error(`numShards (1 to ${NATIVE_TEST_LIMITS.maxShards}) and shardIndex (0 to numShards-1) go together.`);
      }
      out.numShards = n;
      out.shardIndex = i;
    }
    if (b.classes !== undefined) {
      if (!Array.isArray(b.classes) || b.classes.length === 0 || b.classes.length > NATIVE_TEST_LIMITS.maxClasses
        || !b.classes.every((c) => typeof c === 'string' && c.length <= 300 && CLASS_FILTER.test(c))) {
        throw new Error('classes must be a list of class names, each optionally #method.');
      }
      out.classes = b.classes as string[];
    }
    return out;
  }
  if (b.framework === 'maestro') {
    for (const k of ['testAppId', 'runner', 'numShards', 'shardIndex', 'classes']) {
      if (b[k] !== undefined) throw new Error(`\`${k}\` is for Espresso; a Maestro run takes a flow.`);
    }
    if (typeof b.flow !== 'string' || !b.flow.trim()) throw new Error('A Maestro run needs `flow`: the YAML text of one flow.');
    if (new TextEncoder().encode(b.flow).length > NATIVE_TEST_LIMITS.flowBytes) {
      throw new Error(`The flow is longer than ${NATIVE_TEST_LIMITS.flowBytes} bytes.`);
    }
    return { framework: 'maestro', flow: b.flow, timeoutSeconds };
  }
  throw new Error('framework must be "espresso" or "maestro".');
}

/** The `am instrument` argv after `am instrument`, for one run. Pure, so the tests read the exact words. */
export function instrumentArgs(p: EspressoParams, testPackage: string, runner: string): string[] {
  const args = ['-w', '-r'];
  if (p.numShards !== undefined && p.shardIndex !== undefined) {
    args.push('-e', 'numShards', String(p.numShards), '-e', 'shardIndex', String(p.shardIndex));
  }
  if (p.classes?.length) args.push('-e', 'class', p.classes.join(','));
  args.push(`${testPackage}/${runner}`);
  return args;
}

const bound = (s: string | undefined): string | undefined =>
  s === undefined ? undefined
    : s.length > NATIVE_TEST_LIMITS.failureChars ? `${s.slice(0, NATIVE_TEST_LIMITS.failureChars)}\n[truncated]` : s;

/**
 * Parse `am instrument -w -r` output (AndroidJUnitRunner's raw status protocol) into tests.
 *
 * Each test is a START block (`INSTRUMENTATION_STATUS_CODE: 1`) and an END block whose code says
 * what happened: 0 passed, -2 failed, -3 ignored, -4 assumption failed (both skipped), -1 error. A
 * test that STARTED and never ended is the process dying under it, and is a failure carrying
 * whatever the runner said last, rather than a test that silently vanished from the counts.
 */
export function parseInstrumentation(raw: string): NativeRunOutcome {
  const tests: NativeTestResult[] = [];
  let block: Record<string, string> = {};
  let lastKey: string | null = null;
  let started: { name: string; at: number } | null = null;
  let runError: string | undefined;
  let tail: Record<string, string> = {};
  let sawCode = false;
  let clock = 0;

  const name = (b: Record<string, string>) => `${b.class ?? '?'}#${b.test ?? '?'}`;
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    let m = /^INSTRUMENTATION_STATUS: ([^=]+)=(.*)$/.exec(line);
    if (m) { block[m[1]!] = m[2]!; lastKey = m[1]!; continue; }
    m = /^INSTRUMENTATION_STATUS_CODE: (-?\d+)/.exec(line);
    if (m) {
      const code = Number(m[1]);
      const n = name(block);
      clock++;
      // A status with no test in it is am instrument talking about the run, not a test: measured on
      // the lab (Android 17), a missing runner is `Error=Unable to find instrumentation info…` with
      // code -1. It is the run's error, and never a test named "?#?".
      if (block.test === undefined && block.class === undefined) {
        if (code < 0 && !runError) runError = (block.Error ?? block.stream ?? 'am instrument reported an error').trim();
        block = {};
        lastKey = null;
        continue;
      }
      if (code === 1) {
        if (started) tests.push({ name: started.name, status: 'failed', failure: 'the test started and never finished' });
        started = { name: n, at: clock };
      } else {
        const status = code === 0 ? 'passed' : code === -3 || code === -4 ? 'skipped' : 'failed';
        tests.push({ name: n, status, ...(status === 'failed' ? { failure: bound(block.stack ?? block.stream ?? 'failed') } : {}) });
        started = null;
      }
      block = {};
      lastKey = null;
      continue;
    }
    m = /^INSTRUMENTATION_RESULT: ([^=]+)=(.*)$/.exec(line);
    if (m) { tail[m[1]!] = m[2]!; lastKey = `R:${m[1]}`; continue; }
    m = /^INSTRUMENTATION_CODE: (-?\d+)/.exec(line);
    if (m) { sawCode = true; continue; }
    // Anywhere in the line: Android 17 prints it inside `onError: … message=INSTRUMENTATION_FAILED: …`
    // and again as `android.util.AndroidException: INSTRUMENTATION_FAILED: …` (lab, 2026-12-25).
    m = /INSTRUMENTATION_FAILED: (.*)$/.exec(line);
    if (m) { runError ??= `INSTRUMENTATION_FAILED: ${m[1]!.trim()}`; lastKey = null; continue; }
    // A value continues on the next lines until the next key: stacks are multi-line.
    if (lastKey) {
      if (lastKey.startsWith('R:')) tail[lastKey.slice(2)] += `\n${line}`;
      else block[lastKey] += `\n${line}`;
    }
  }
  const shortMsg = tail.shortMsg ?? tail.longMsg;
  if (started) {
    tests.push({ name: started.name, status: 'failed', failure: bound(`the test process died: ${shortMsg ?? 'no reason given'}`) });
  }
  if (!runError && shortMsg) runError = `the test process crashed: ${shortMsg.trim()}`;
  if (!runError && !sawCode && tests.length === 0) runError = 'am instrument ended without a result: is this a test APK with an instrumentation runner?';
  return { tests: tests.slice(0, NATIVE_TEST_LIMITS.maxResults), ...(runError ? { runError: bound(runError) } : {}) };
}

const unescapeXml = (s: string): string => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, '&');

const attr = (tag: string, key: string): string | undefined => {
  const m = new RegExp(`\\s${key}="([^"]*)"`).exec(tag);
  return m ? unescapeXml(m[1]!) : undefined;
};

/**
 * Parse a JUnit XML report (what `maestro test --format junit` writes) into tests. Small on
 * purpose: `<testcase>` with an optional `<failure>`, `<error>` or `<skipped>` child is the whole
 * of what JUnit reporters agree on.
 */
export function parseJUnitXml(xml: string): NativeTestResult[] {
  const tests: NativeTestResult[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) && tests.length < NATIVE_TEST_LIMITS.maxResults) {
    const head = m[1]!;
    const body = m[3] ?? '';
    const cls = attr(head, 'classname');
    const nm = attr(head, 'name') ?? '?';
    const time = attr(head, 'time');
    const durationMs = time !== undefined && Number.isFinite(Number(time)) ? Math.round(Number(time) * 1000) : undefined;
    const fail = /<(failure|error)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    const skipped = /<skipped\b/.test(body);
    const failure = fail ? bound([attr(fail[2]!, 'message'), fail[4] ? unescapeXml(fail[4].trim()) : ''].filter(Boolean).join('\n') || 'failed') : undefined;
    tests.push({
      name: cls && cls !== nm ? `${cls}#${nm}` : nm,
      status: fail ? 'failed' : skipped ? 'skipped' : 'passed',
      ...(failure ? { failure } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  }
  return tests;
}
