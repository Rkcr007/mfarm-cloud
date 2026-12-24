import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDeviceSettings, settingsLeftBehind, type Shell } from '../src/device-settings.ts';

/**
 * A persona's phone, set up and proven undone (ADR-0064 §5, E2.1), against a simulated phone that
 * answers each command the way the farm's Cuttlefish did in E0.2 (ADR-0064, "Measured").
 */
class SimPhone {
  font: string = 'null';
  night = 'no';
  contrast = 'null';
  size: string | null = null;
  density: string | null = null;
  locales = new Map<string, string[]>();
  installed = new Set(['com.acme']);
  /** Settings this phone silently refuses to change, as a build that ignores one would. */
  ignore = new Set<string>();
  calls: string[][] = [];

  sh: Shell = async (a) => {
    this.calls.push(a);
    const k = a.join(' ');
    if (k === 'settings get system font_scale') return this.font;
    if (a[0] === 'settings' && a[1] === 'put' && a[3] === 'font_scale') { if (!this.ignore.has('font')) this.font = a[4]!; return ''; }
    if (k === 'cmd uimode night') return `Night mode: ${this.night}`;
    if (a[0] === 'cmd' && a[1] === 'uimode' && a[2] === 'night') { if (!this.ignore.has('night')) this.night = a[3]!; return `Night mode: ${this.night}`; }
    if (k === 'settings get secure high_text_contrast_enabled') return this.contrast;
    if (a[1] === 'put' && a[3] === 'high_text_contrast_enabled') { this.contrast = a[4]!; return ''; }
    if (a[1] === 'locale' && a[2] === 'set-app-locales') { if (!this.ignore.has('locale')) this.locales.set(a[3]!, [a[5]!]); return ''; }
    if (a[1] === 'locale' && a[2] === 'get-app-locales') {
      if (!this.installed.has(a[3]!)) throw new Error(`adb exited 255: Unknown package: ${a[3]}`);
      return `Locales for ${a[3]} for user 0 are [${(this.locales.get(a[3]!) ?? []).join(',')}]`;
    }
    if (k === 'wm size') return `Physical size: 720x1348${this.size ? `\nOverride size: ${this.size}` : ''}`;
    if (a[0] === 'wm' && a[1] === 'size') { this.size = a[2]!; return ''; }
    if (k === 'wm density') return `Physical density: 280${this.density ? `\nOverride density: ${this.density}` : ''}`;
    if (a[0] === 'wm' && a[1] === 'density') { this.density = a[2]!; return ''; }
    throw new Error(`unexpected command: ${k}`);
  };

  /** A powerwash, as measured: everything back to its default and the app gone. */
  powerwash(): void {
    this.font = 'null'; this.night = 'no'; this.contrast = 'null'; this.size = null; this.density = null;
    this.locales.clear(); this.installed.clear();
  }
}

const ALL = { fontScale: 2, theme: 'dark', highContrast: true, locale: 'ar-EG', screen: { width: 1600, height: 2560, density: 320 } } as const;

test('every setting is applied and read back; a powerwash leaves nothing behind', async () => {
  const p = new SimPhone();
  await applyDeviceSettings(p.sh, ALL, 'com.acme');
  assert.equal(p.font, '2');
  assert.equal(p.night, 'yes');
  assert.deepEqual(p.locales.get('com.acme'), ['ar-EG']);
  assert.equal(p.size, '1600x2560');
  assert.match(String(await settingsLeftBehind(p.sh, ['com.acme'])), /font_scale 2; night mode "Night mode: yes"; high-contrast text on; screen size override 1600x2560; density override 320; com\.acme's language ar-EG/);
  p.powerwash();
  assert.equal(await settingsLeftBehind(p.sh, ['com.acme']), null, 'the app is gone with its language');
});

test('a setting the phone did not take fails, naming it and what the phone said — never a silent default', async () => {
  const p = new SimPhone();
  p.ignore.add('font');
  await assert.rejects(applyDeviceSettings(p.sh, { fontScale: 2, theme: 'dark' }, 'com.acme'), /did not take: font_scale reads null, asked 2$/);
  const q = new SimPhone();
  q.ignore.add('locale');
  await assert.rejects(applyDeviceSettings(q.sh, { locale: 'ja' }, 'com.acme'), /com\.acme's language reads "Locales for com\.acme for user 0 are \[\]", asked ja/);
  await assert.rejects(applyDeviceSettings(q.sh, { locale: 'ja' }), /no app to set it on/);
});

test('a reset that skips one revert is caught: the planted leak', async () => {
  const p = new SimPhone();
  await applyDeviceSettings(p.sh, { fontScale: 1.3, theme: 'light' }, 'com.acme');
  const font = p.font;
  p.powerwash();
  p.font = font; // the planted leak: a reset that did not undo the font
  assert.equal(await settingsLeftBehind(p.sh), 'font_scale 1.3');
  p.font = '1.0';
  assert.equal(await settingsLeftBehind(p.sh), null, '1.0 is the default, written out');
});
