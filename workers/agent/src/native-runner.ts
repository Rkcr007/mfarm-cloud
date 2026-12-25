/**
 * Native test runners on one adb device (ADR-0080): Espresso through `am instrument`, and one Maestro
 * flow run by the Maestro CLI on the device's host. Shared by Cuttlefish and a physical phone: both
 * are an adb serial, and neither runner cares which.
 *
 * A RUN'S OUTPUT IS THE RESULT, EVEN WHEN THE RUN FAILS. `am instrument` exits 0 with failing tests
 * and Maestro exits non-zero with a perfectly good JUnit report, so neither exit code decides
 * anything here: the output is always kept and handed to the parser, which is what says what happened.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Captured { code: number | null; stdout: string; stderr: string; timedOut: boolean }

/** Spawn and collect, never rejecting on an exit code. Bounded: a runner that prints forever is cut at 32 MB. */
export function capture(bin: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<Captured> {
  const LIMIT = 32 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, env ? { env } : {});
    let stdout = '', stderr = '', timedOut = false;
    const t = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, timeoutMs);
    p.stdout.on('data', (d) => { if (stdout.length < LIMIT) stdout += d; });
    p.stderr.on('data', (d) => { if (stderr.length < LIMIT) stderr += d; });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, stdout, stderr, timedOut }); });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * The runner a test package declares, read from the device: `pm list instrumentation` prints
 * `instrumentation:<pkg>/<runner> (target=<app>)`. Undefined when the package declares none, which
 * is an APK that is not a test APK.
 */
export function runnerFrom(listing: string, testPackage: string): string | undefined {
  for (const line of listing.split('\n')) {
    const m = /^instrumentation:([^/\s]+)\/(\S+)/.exec(line.trim());
    if (m && m[1] === testPackage) return m[2]!.startsWith('.') ? `${testPackage}${m[2]}` : m[2]!;
  }
  return undefined;
}

/** `am instrument` on `serial`, returning the raw output the parser reads. */
export async function instrumentOn(
  adb: string, serial: string, testPackage: string, runner: string | undefined,
  args: (runner: string) => string[], timeoutMs: number,
): Promise<string> {
  let r = runner;
  if (!r) {
    const listing = await capture(adb, ['-s', serial, 'shell', 'pm', 'list', 'instrumentation'], 30_000);
    r = runnerFrom(listing.stdout, testPackage);
    if (!r) throw new Error(`${testPackage} declares no instrumentation runner: is it the test APK (the one Gradle builds with assembleAndroidTest)?`);
  }
  const out = await capture(adb, ['-s', serial, 'shell', 'am', 'instrument', ...args(r)], timeoutMs);
  if (out.timedOut) {
    // Stopped, so the next session does not inherit a runner still going.
    await capture(adb, ['-s', serial, 'shell', 'am', 'force-stop', testPackage], 30_000).catch(() => undefined);
    return `${out.stdout}\nINSTRUMENTATION_FAILED: the run took longer than ${Math.round(timeoutMs / 1000)} s and was stopped\n`;
  }
  // Both streams: the tests are on stdout, and a run that could not start says why on stderr.
  return `${out.stdout}\n${out.stderr}`;
}

/** True when `maestro` answers `--version` on this host. Asked once at start, like every capability probe. */
export async function maestroAvailable(bin: string): Promise<boolean> {
  try {
    const r = await capture(bin, ['--version'], 60_000);
    return r.code === 0 && /\d+\.\d+/.test(r.stdout + r.stderr);
  } catch {
    return false;
  }
}

/**
 * One flow, run by the Maestro CLI against `serial`, returning its JUnit report. A flow that fails
 * still writes one; a flow Maestro could not even start (bad YAML, no device) writes none, and then
 * Maestro's own words are the error.
 */
export async function maestroOn(bin: string, serial: string, flowYaml: string, timeoutMs: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mfarm-maestro-'));
  try {
    const flow = join(dir, 'flow.yaml');
    const report = join(dir, 'report.xml');
    await writeFile(flow, flowYaml);
    const r = await capture(bin, ['--device', serial, 'test', flow, '--format', 'junit', '--output', report], timeoutMs,
      { ...process.env, MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true' });
    const xml = await readFile(report, 'utf8').catch(() => null);
    if (xml && /<testcase\b/.test(xml)) return xml;
    const said = `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-6).join('\n');
    throw new Error(r.timedOut
      ? `the flow took longer than ${Math.round(timeoutMs / 1000)} s and was stopped`
      : `maestro wrote no report (exit ${r.code}): ${said || 'no output'}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
