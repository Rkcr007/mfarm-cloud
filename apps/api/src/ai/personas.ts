import { parseDeviceSettings, describeDeviceSettings, type DeviceSettings } from '@mfarm/protocol';

/**
 * PERSONAS (ADR-0064 §6, AI Explore E2.2): who explores an app, and what their phone is set to.
 *
 * Data, never code paths: a persona is words for the model (who they are, what they want) and
 * device settings for the worker (`mfarm:deviceSettings`, E2.1). The built-in ten are adapted from
 * pierridotite/mobile-agent-testers' `personas.json` (MIT, credited in NOTICE). Its Android ones,
 * with two changes:
 *   - a flaky network is not a device setting (`svc` gives on and off only, ADR-0064 "Measured"),
 *     so it is not claimed;
 *   - a colour filter is not applied on the device, whose screen capture ignores Android's
 *     daltonizer: it is kept on the persona, for the run to apply to the screenshot (E2.3).
 * Android only until the farm has iOS hosts (ADR-0055).
 */
export const COLOUR_FILTERS = ['deuteranopia', 'protanopia', 'tritanopia'] as const;
export type ColourFilter = (typeof COLOUR_FILTERS)[number];

export interface Persona {
  /** `builtin:<key>` for the library's own; a uuid for an org's. */
  id: string;
  name: string;
  /** Who they are: age, work, what they read, how they use a phone. */
  about: string;
  /** What they are trying to do with the app. */
  goal: string;
  settings: DeviceSettings;
  colourFilter?: ColourFilter;
  builtIn: boolean;
}

const builtIn = (
  key: string, name: string, about: string, goal: string, settings: DeviceSettings, colourFilter?: ColourFilter,
): Persona => ({ id: `builtin:${key}`, name, about, goal, settings, ...(colourFilter ? { colourFilter } : {}), builtIn: true });

export const BUILT_IN_PERSONAS: readonly Persona[] = [
  builtIn('anna', 'Anna', 'Retired teacher, 68. Little patience with jargon; uses large text.',
    'Create an account and set up a first item without help.', { locale: 'en-GB', fontScale: 1.3, theme: 'light' }),
  builtIn('malik', 'Malik', 'Student, 21. Skips every text, taps fast, dark mode everywhere.',
    'Reach the main feature as fast as possible, skipping optional steps.', { locale: 'en-US', fontScale: 1, theme: 'dark' }),
  builtIn('layla', 'Layla', 'Pharmacist, 39. Reads Arabic and expects every screen to flow right to left.',
    'Do the main task end to end, checking that text, icons and arrows are mirrored.', { locale: 'ar-EG', fontScale: 1.15, theme: 'light' }),
  builtIn('kenji', 'Kenji', 'Office worker, 29. Reads Japanese; uses the app one-handed on the train.',
    'Finish the main task in short sessions, leaving the app and coming back.', { locale: 'ja-JP', fontScale: 1, theme: 'dark' }),
  builtIn('grace', 'Grace', 'Retired nurse, 74. Low vision; uses Android’s largest font size (200%) and high-contrast text.',
    'Read every screen and complete one task without zooming.', { locale: 'en-US', fontScale: 2, theme: 'light', highContrast: true }),
  builtIn('lucia', 'Lucía', 'Teacher, 47. Uses the family tablet; reads Spanish.',
    'Use the main feature on the big screen and judge whether the layout uses the space.',
    { locale: 'es-ES', fontScale: 1, theme: 'light', screen: { width: 1600, height: 2560, density: 320 } }),
  builtIn('ravi', 'Ravi', 'Shop owner, 44. Reads Hindi, new to apps, careful with every button.',
    'Understand what the app is for and finish one task without English.', { locale: 'hi-IN', fontScale: 1.15, theme: 'light' }),
  builtIn('olga', 'Olga', 'Translator, 36. Reads Russian; spots clumsy wording and cut-off labels.',
    'Go through every settings screen and check that each label fits.', { locale: 'ru-RU', fontScale: 1, theme: 'dark' }),
  builtIn('felipe', 'Felipe', 'Delivery rider, 27. Reads Portuguese, red-green colour blind, taps fast between deliveries.',
    'Get to the main feature as fast as possible and use it twice in a row.', { locale: 'pt-BR', fontScale: 1.15, theme: 'light' }, 'deuteranopia'),
  builtIn('mehmet', 'Mehmet', 'Engineer, 33. Reads Turkish; types names with İ, ş and ğ and tries odd input.',
    'Fill every text field with Turkish characters, emoji and very long text.', { locale: 'tr-TR', fontScale: 1, theme: 'dark' }),
];

export const PERSONA_LIMITS = { name: 40, about: 400, goal: 400 } as const;

export type PersonaInput = Pick<Persona, 'name' | 'about' | 'goal' | 'settings'> & { colourFilter: ColourFilter | null };

/**
 * An org's persona as sent, or why it cannot be. `partial` for an edit: only what is present is
 * checked and returned. Words are trimmed and bounded; the settings go through the same parser the
 * hub uses, so a persona that saves is one the hub will accept.
 */
export function parsePersona(body: unknown, partial = false): { persona: Partial<PersonaInput> } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'must be an object' };
  const o = body as Record<string, unknown>;
  const known = new Set(['name', 'about', 'goal', 'settings', 'colourFilter']);
  const unknown = Object.keys(o).filter((k) => !known.has(k));
  if (unknown.length) return { error: `unknown field ${unknown.map((k) => JSON.stringify(k)).join(', ')}` };
  const out: Partial<PersonaInput> = {};
  for (const f of ['name', 'about', 'goal'] as const) {
    if (o[f] === undefined) {
      if (!partial) return { error: `${f} is required` };
      continue;
    }
    const v = typeof o[f] === 'string' ? (o[f] as string).trim() : '';
    if (!v) return { error: `${f} must be some words` };
    if (v.length > PERSONA_LIMITS[f]) return { error: `${f} is at most ${PERSONA_LIMITS[f]} characters` };
    out[f] = v;
  }
  if (o.settings !== undefined) {
    const s = parseDeviceSettings(o.settings);
    if ('error' in s) return { error: `settings ${s.error}` };
    out.settings = s.settings;
  } else if (!partial) {
    return { error: 'settings is required: at least the app’s language, e.g. { "locale": "en-GB" }' };
  }
  if (o.colourFilter !== undefined) {
    if (o.colourFilter !== null && !COLOUR_FILTERS.includes(o.colourFilter as ColourFilter)) {
      return { error: `colourFilter must be one of ${COLOUR_FILTERS.join(', ')}, or null` };
    }
    out.colourFilter = o.colourFilter as ColourFilter | null;
  }
  return { persona: out };
}

/** A persona as the API returns it, with its settings in words. */
export function personaJson(p: Persona & { archivedAt?: string | null; createdAt?: string; updatedAt?: string }) {
  return { ...p, settingsText: describeDeviceSettings(p.settings) };
}
