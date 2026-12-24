/**
 * AN EXPLORATION'S SETUP (E4.5, plan §5.5, migration 084): what is done to the phone before the
 * persona's first step, so it starts on the screen that matters with a clean context — permissions
 * granted, files in the Download folder, a sign-in replayed with no model, and a deep link opened.
 *
 * Each is an ordinary driver command through the hub (no shell, ADR-0057 §A2). Each is recorded as
 * a step of its own (`setup`, result `done`), so the run says what was done to the phone; a step that
 * did not work stops the run with the screen it was on — one screenshot, not a persona lost on the
 * wrong screen spending turns. Pure validation lives here; the runner applies it.
 */
import { badRequest } from '../http/errors.ts';

export interface SetupFile {
  /** A plain file name: it lands in `/sdcard/Download/<name>`. */
  name: string;
  sizeBytes: number;
  /** Base64, until it is on the phone; dropped then (the column keeps the name and size). */
  data?: string;
}

export interface RunSetup {
  /** A saved test with a route, replayed with no model before the persona starts: the sign-in. */
  test: string | null;
  deepLink: string | null;
  permissions: string[];
  files: SetupFile[];
}

export const SETUP_MAX_PERMISSIONS = 12;
export const SETUP_MAX_FILES = 3;
/** All files together, decoded. The hub's body limit is far above it; the column's is just above. */
export const SETUP_MAX_FILE_BYTES = 256 * 1024;

const PERMISSION = /^android\.permission\.[A-Z][A-Z0-9_]{1,80}$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/;
/** A URL with a scheme: `https://…`, `pantry://item/4`. Never `javascript:` or `file:`. */
export const DEEP_LINK = /^(?!javascript:|file:|content:|intent:)[a-z][a-z0-9+.-]{1,30}:\/\/\S{1,480}$/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The request body's shape, for Fastify. */
export const SETUP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    test: { type: 'string', minLength: 36, maxLength: 36 },
    deepLink: { type: 'string', minLength: 4, maxLength: 512 },
    permissions: { type: 'array', maxItems: SETUP_MAX_PERMISSIONS, items: { type: 'string', minLength: 1, maxLength: 100 } },
    files: {
      type: 'array', maxItems: SETUP_MAX_FILES,
      items: {
        type: 'object', additionalProperties: false, required: ['name', 'data'],
        properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, data: { type: 'string', maxLength: 400_000 } },
      },
    },
  },
} as const;

export interface SetupBody { test?: string; deepLink?: string; permissions?: string[]; files?: Array<{ name: string; data: string }> }

/** A setup as sent, checked and in the stored shape — or a 400 saying what is wrong with it. */
export function setupOf(b: SetupBody): RunSetup {
  const permissions = [...new Set(b.permissions ?? [])];
  const bad = permissions.find((p) => !PERMISSION.test(p));
  if (bad) throw badRequest(`“${bad.slice(0, 100)}” is not an Android permission: send its full name, like android.permission.CAMERA.`);
  if (b.deepLink !== undefined && !DEEP_LINK.test(b.deepLink)) {
    throw badRequest('The deep link is not a URL the app can open: it needs a scheme, like https:// or yourapp://, and no spaces.');
  }
  let total = 0;
  const files = (b.files ?? []).map((f) => {
    if (!FILE_NAME.test(f.name) || f.name.includes('..')) throw badRequest(`“${f.name.slice(0, 80)}” is not a plain file name.`);
    if (!BASE64.test(f.data)) throw badRequest(`The file “${f.name}” is not base64.`);
    const sizeBytes = Buffer.from(f.data, 'base64').length;
    total += sizeBytes;
    return { name: f.name, sizeBytes, data: f.data };
  });
  if (total > SETUP_MAX_FILE_BYTES) throw badRequest(`The setup's files are ${total} bytes; at most ${SETUP_MAX_FILE_BYTES} in all.`);
  if (new Set(files.map((f) => f.name)).size !== files.length) throw badRequest('Two setup files have the same name.');
  const s: RunSetup = { test: b.test ?? null, deepLink: b.deepLink ?? null, permissions, files };
  if (!s.test && !s.deepLink && !s.permissions.length && !s.files.length) throw badRequest('The setup is empty.');
  return s;
}

/** The setup as anyone reading the run sees it: never a file's bytes. */
export function setupJson(s: RunSetup | null | undefined): RunSetup | null {
  if (!s) return null;
  return { test: s.test ?? null, deepLink: s.deepLink ?? null, permissions: s.permissions ?? [],
    files: (s.files ?? []).map(({ name, sizeBytes }) => ({ name, sizeBytes })) };
}

/** A step's words for each part of a setup. */
export const setupWords = {
  permissions: (ps: string[]) => `Granted ${ps.map((p) => p.replace('android.permission.', '')).join(', ')}`,
  file: (f: SetupFile) => `Put ${f.name} (${f.sizeBytes} bytes) in Download`,
  deepLink: (url: string) => `Opened ${url}`,
  test: (name: string) => `Signed in with the saved test “${name}”, replayed with no AI`,
};
