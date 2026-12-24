import type { DeviceSettings } from '@mfarm/protocol';

/**
 * A PERSONA'S PHONE, SET UP AND PROVEN UNDONE (ADR-0064 §5, AI Explore E2.1).
 *
 * Every command here was run on the farm's Cuttlefish before it was written (ADR-0064, "Measured"):
 * each one took effect live, read back as set, and a powerwash returned it to its default.
 *
 * `sh` runs one `adb shell` command (argv, never a string) and returns its output. Pure otherwise,
 * so a test can drive it against a simulated device, and so a planted leak (a reset that skips the
 * revert) is caught by the same code the farm runs.
 */
export type Shell = (args: string[]) => Promise<string>;

/** What a device reads back with nothing applied. A missing setting reads `null`. */
const DEFAULT_FONT = 1;

const fontOf = (raw: string) => (raw.trim() === 'null' || raw.trim() === '' ? DEFAULT_FONT : Number(raw.trim()));
const nightOf = (raw: string) => /Night mode:\s*yes/i.test(raw) ? 'dark' : /Night mode:\s*(no|auto|custom)/i.test(raw) ? 'light' : null;
const contrastOf = (raw: string) => raw.trim() === '1';
const localesOf = (raw: string) => raw.match(/\[([^\]]*)\]/)?.[1]?.split(',').map((l) => l.trim()).filter(Boolean) ?? null;
const overrideOf = (raw: string, what: 'size' | 'density') =>
  raw.match(new RegExp(`Override ${what}:\\s*(\\S+)`))?.[1] ?? null;

/**
 * Apply each setting, then read every one back. Throws naming each setting that did not read back
 * as asked, with what the device said; resolves only when the device is as the session asked.
 */
export async function applyDeviceSettings(sh: Shell, s: DeviceSettings, packageName?: string): Promise<void> {
  if (s.locale && !packageName) throw new Error('a language was asked for with no app to set it on');
  if (s.fontScale !== undefined) await sh(['settings', 'put', 'system', 'font_scale', String(s.fontScale)]);
  if (s.theme) await sh(['cmd', 'uimode', 'night', s.theme === 'dark' ? 'yes' : 'no']);
  if (s.highContrast !== undefined) {
    await sh(['settings', 'put', 'secure', 'high_text_contrast_enabled', s.highContrast ? '1' : '0']);
  }
  if (s.locale) await sh(['cmd', 'locale', 'set-app-locales', packageName!, '--locales', s.locale]);
  if (s.screen) {
    await sh(['wm', 'size', `${s.screen.width}x${s.screen.height}`]);
    await sh(['wm', 'density', String(s.screen.density)]);
  }

  const wrong: string[] = [];
  if (s.fontScale !== undefined) {
    const raw = await sh(['settings', 'get', 'system', 'font_scale']);
    if (Math.abs(fontOf(raw) - s.fontScale) > 0.001) wrong.push(`font_scale reads ${raw.trim() || 'nothing'}, asked ${s.fontScale}`);
  }
  if (s.theme) {
    const raw = await sh(['cmd', 'uimode', 'night']);
    if (nightOf(raw) !== s.theme) wrong.push(`night mode reads "${raw.trim()}", asked ${s.theme}`);
  }
  if (s.highContrast !== undefined) {
    const raw = await sh(['settings', 'get', 'secure', 'high_text_contrast_enabled']);
    if (contrastOf(raw) !== s.highContrast) wrong.push(`high_text_contrast_enabled reads ${raw.trim() || 'nothing'}, asked ${s.highContrast ? 1 : 0}`);
  }
  if (s.locale) {
    const raw = await sh(['cmd', 'locale', 'get-app-locales', packageName!]);
    const got = localesOf(raw);
    if (!got || got[0] !== s.locale) wrong.push(`${packageName}'s language reads "${raw.trim()}", asked ${s.locale}`);
  }
  if (s.screen) {
    const size = overrideOf(await sh(['wm', 'size']), 'size');
    const density = overrideOf(await sh(['wm', 'density']), 'density');
    if (size !== `${s.screen.width}x${s.screen.height}`) wrong.push(`screen size reads ${size ?? 'no override'}, asked ${s.screen.width}x${s.screen.height}`);
    if (density !== String(s.screen.density)) wrong.push(`density reads ${density ?? 'no override'}, asked ${s.screen.density}`);
  }
  if (wrong.length) throw new Error(`did not take: ${wrong.join('; ')}`);
}

/**
 * WHAT A RESET LEFT BEHIND, or null when every setting this module can apply is at its default.
 * Read after EVERY reset of a device that can take settings, not only after a session that asked
 * for them: an agent that restarted has forgotten which sessions did, and the read costs ~0.5 s.
 * `packages` are the apps a language was set for, when the agent remembers them; a powerwash
 * removes the app itself, so an app that is gone has no language to leak.
 */
export async function settingsLeftBehind(sh: Shell, packages: string[] = []): Promise<string | null> {
  const left: string[] = [];
  const font = fontOf(await sh(['settings', 'get', 'system', 'font_scale']));
  if (Math.abs(font - DEFAULT_FONT) > 0.001) left.push(`font_scale ${font}`);
  const night = await sh(['cmd', 'uimode', 'night']);
  if (nightOf(night) !== 'light') left.push(`night mode "${night.trim()}"`);
  if (contrastOf(await sh(['settings', 'get', 'secure', 'high_text_contrast_enabled']))) left.push('high-contrast text on');
  const size = overrideOf(await sh(['wm', 'size']), 'size');
  if (size) left.push(`screen size override ${size}`);
  const density = overrideOf(await sh(['wm', 'density']), 'density');
  if (density) left.push(`density override ${density}`);
  for (const pkg of packages) {
    let raw: string;
    try { raw = await sh(['cmd', 'locale', 'get-app-locales', pkg]); } catch { continue; }
    const got = localesOf(raw);
    if (got && got.length) left.push(`${pkg}'s language ${got.join(',')}`);
  }
  return left.length ? left.join('; ') : null;
}
