/**
 * Network shaping on the HOST side of a Cuttlefish device's interfaces (ADR-0078).
 *
 * WHY THE HOST. Inside the guest a test app could see it, the guest's own reset would race it, and
 * `adb shell tc` needs root the image may not give. On the host, the device is simply on a slow
 * network. The taps are the device's only way out: `cvd-mtap-NN` (the mobile data path the guest's
 * `buried_eth0` routes through, measured on the lab), `cvd-etap-NN` and `cvd-wifiap-NN`. All three
 * are shaped, so the guest cannot route around a shape by switching networks.
 *
 * DIRECTION. A tap's egress is what the guest RECEIVES, so the download shape is a `netem` root
 * qdisc on the tap. What the guest SENDS arrives as the tap's ingress, which cannot be queued, so it
 * is redirected to an `ifb` device and shaped on that device's egress (the standard Linux recipe).
 *
 * WHAT IS NOT SHAPED. adb (vsock), the live view (the host's own streamer) and Appium's commands all
 * reach the device without crossing a tap. So `offline` takes the APP's network away and leaves the
 * test in control of the device, which is the point.
 *
 * Every command runs as `sudo -n` (no password prompt, fail instead). The capability is declared
 * only after a probe proves that works, and `networkLeft` reads the qdiscs back rather than
 * remembering what it did.
 */
import type { NetworkProfile } from '@mfarm/protocol';

/** Runs one privileged command (`tc …` or `ip …`) and answers its stdout, or rejects. */
export type PrivExec = (args: string[]) => Promise<string>;

const pad = (n: number) => String(n).padStart(2, '0');

/** The host interfaces cvd gives instance `n`, in the order they are shaped. */
export function tapsFor(instanceNum: number): string[] {
  return [`cvd-mtap-${pad(instanceNum)}`, `cvd-etap-${pad(instanceNum)}`, `cvd-wifiap-${pad(instanceNum)}`];
}

/** The ifb device carrying a tap's upload. Linux caps a name at 15 characters; these are at most 13. */
export function ifbFor(tap: string): string {
  return tap.replace(/^cvd-/, 'ifb-');
}

/**
 * `netem` arguments for one direction. Half the round-trip latency and jitter goes each way, so the
 * RTT a ping sees is the profile's `latencyMs`. A rate of 0 means unshaped in that direction; loss
 * applies both ways, which is what a lossy link does.
 */
export function netemArgs(p: NetworkProfile, dir: 'down' | 'up'): string[] {
  const args: string[] = [];
  if (p.name === 'offline') return ['loss', '100%'];
  const delay = Math.round(p.latencyMs / 2);
  const jitter = Math.round(p.jitterMs / 2);
  if (delay > 0 || jitter > 0) args.push('delay', `${delay}ms`, ...(jitter > 0 ? [`${jitter}ms`] : []));
  if (p.lossPercent > 0) args.push('loss', `${p.lossPercent}%`);
  const kbps = dir === 'down' ? p.downKbps : p.upKbps;
  if (kbps > 0) args.push('rate', `${kbps}kbit`);
  return args;
}

/** The interfaces that exist on this host for this instance. A missing one is not an error. */
export async function presentTaps(exec: PrivExec, instanceNum: number): Promise<string[]> {
  const out: string[] = [];
  for (const tap of tapsFor(instanceNum)) {
    if (await exec(['ip', 'link', 'show', 'dev', tap]).then(() => true, () => false)) out.push(tap);
  }
  return out;
}

/**
 * Whether this host can shape these taps: `tc` runs without a password, and an `ifb` device can be
 * made (the module loads). Leaves nothing behind.
 */
export async function canShape(exec: PrivExec, taps: string[]): Promise<boolean> {
  if (!taps.length) return false;
  try {
    await exec(['tc', 'qdisc', 'show', 'dev', taps[0]!]);
    const probe = `${ifbFor(taps[0]!)}`;
    await exec(['ip', 'link', 'add', probe, 'type', 'ifb']).catch((e: Error) => {
      if (!/exists/i.test(e.message)) throw e;
    });
    await exec(['ip', 'link', 'del', probe]);
    return true;
  } catch {
    return false;
  }
}

/** Shape every tap: download on the tap, upload on its ifb. Replaces any shape already there. */
export async function applyShape(exec: PrivExec, taps: string[], p: NetworkProfile): Promise<void> {
  for (const tap of taps) {
    const ifb = ifbFor(tap);
    await exec(['tc', 'qdisc', 'replace', 'dev', tap, 'root', 'netem', ...netemArgs(p, 'down')]);
    await exec(['ip', 'link', 'add', ifb, 'type', 'ifb']).catch((e: Error) => {
      if (!/exists/i.test(e.message)) throw e;
    });
    await exec(['ip', 'link', 'set', 'dev', ifb, 'up']);
    // Deleted first so a second shape in one session does not stack a second redirect filter.
    await exec(['tc', 'qdisc', 'del', 'dev', tap, 'ingress']).catch(() => { /* none yet */ });
    await exec(['tc', 'qdisc', 'add', 'dev', tap, 'handle', 'ffff:', 'ingress']);
    await exec(['tc', 'filter', 'add', 'dev', tap, 'parent', 'ffff:', 'protocol', 'all',
      'matchall', 'action', 'mirred', 'egress', 'redirect', 'dev', ifb]);
    await exec(['tc', 'qdisc', 'replace', 'dev', ifb, 'root', 'netem', ...netemArgs(p, 'up')]);
  }
}

/**
 * Take every shape off. Each step is allowed to fail (there may be nothing to remove); whether the
 * device is clean is `shapeLeft`'s answer, read from the kernel, not this function's.
 */
export async function clearShape(exec: PrivExec, taps: string[]): Promise<void> {
  for (const tap of taps) {
    await exec(['tc', 'qdisc', 'del', 'dev', tap, 'root']).catch(() => { /* nothing shaped */ });
    await exec(['tc', 'qdisc', 'del', 'dev', tap, 'ingress']).catch(() => { /* nothing redirected */ });
    await exec(['ip', 'link', 'del', ifbFor(tap)]).catch(() => { /* never made */ });
  }
}

/** A sentence naming each tap still shaped, or null when the kernel shows none. */
export async function shapeLeft(exec: PrivExec, taps: string[]): Promise<string | null> {
  const left: string[] = [];
  for (const tap of taps) {
    let shown: string;
    try {
      shown = await exec(['tc', 'qdisc', 'show', 'dev', tap]);
    } catch (e) {
      left.push(`${tap} (could not be read: ${(e as Error).message})`);
      continue;
    }
    if (/\bnetem\b/.test(shown) || /\bingress\b/.test(shown)) left.push(tap);
  }
  return left.length ? `its network is still shaped on ${left.join(', ')}` : null;
}
