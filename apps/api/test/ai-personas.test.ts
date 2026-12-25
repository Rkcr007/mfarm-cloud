process.env.RATE_LIMIT_MAX = '10000';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { parseDeviceSettings } from '@mfarm/protocol';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { createApiKey } from '../src/auth.ts';
import { BUILT_IN_PERSONAS, parsePersona } from '../src/ai/personas.ts';

/**
 * PERSONAS (ADR-0064 §6, AI Explore E2.2): the library's ten and an org's own, under RLS, archived
 * and never deleted.
 */

let app: FastifyInstance;
let orgA: string, orgB: string, keyA: string, keyB: string;
const auth = (k: string) => ({ authorization: `Bearer ${k}` });
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, key = keyA, payload?: unknown) =>
  app.inject({ method, url, headers: auth(key), ...(payload !== undefined ? { payload: payload as object } : {}) });

const ANNA_LIKE = {
  name: 'Priya', about: 'Accountant, 52. Reads English and Tamil; large text.', goal: 'Pay a bill without help.',
  settings: { locale: 'en-IN', fontScale: 1.3 },
};

before(async () => {
  await withSystem(async (c) => {
    orgA = (await c.query(`INSERT INTO orgs (slug,name,max_concurrent) VALUES ($1,'Persona A',5) RETURNING id`,
      [`persona-a-${randomUUID().slice(0, 8)}`])).rows[0].id;
    orgB = (await c.query(`INSERT INTO orgs (slug,name,max_concurrent) VALUES ($1,'Persona B',5) RETURNING id`,
      [`persona-b-${randomUUID().slice(0, 8)}`])).rows[0].id;
  });
  keyA = (await createApiKey(orgA, 'persona test A')).plaintext;
  keyB = (await createApiKey(orgB, 'persona test B')).plaintext;
  app = await buildServer({ logger: false });
});

after(async () => {
  await app?.close();
  await closePools();
});

test('the library’s ten are Android personas whose settings a session would accept', () => {
  assert.equal(BUILT_IN_PERSONAS.length, 10);
  for (const p of BUILT_IN_PERSONAS) {
    assert.match(p.id, /^builtin:[a-z]+$/);
    assert.deepEqual(parseDeviceSettings(p.settings), { settings: p.settings }, `${p.id}: the hub would refuse it`);
    assert.ok(p.settings.locale, `${p.id} reads a language`);
  }
  assert.equal(new Set(BUILT_IN_PERSONAS.map((p) => p.name)).size, 10);
  assert.ok(BUILT_IN_PERSONAS.some((p) => p.settings.locale === 'ar-EG'), 'a right-to-left reader');
  assert.ok(BUILT_IN_PERSONAS.some((p) => p.settings.fontScale === 2), 'the largest font');
  assert.ok(BUILT_IN_PERSONAS.some((p) => p.settings.screen), 'a tablet');
  assert.ok(BUILT_IN_PERSONAS.some((p) => p.colourFilter), 'a colour-blind reader, filtered on the screenshot');
});

test('a persona is checked as the hub would check its settings, and words are bounded', () => {
  assert.deepEqual(parsePersona({ ...ANNA_LIKE, settings: { fontSize: 2 } }), { error: 'settings unknown setting "fontSize"; known: fontScale, theme, highContrast, locale, screen, location, network, captureNetwork' });
  assert.match(String((parsePersona({ ...ANNA_LIKE, name: 'x'.repeat(41) }) as { error: string }).error), /name is at most 40/);
  assert.match(String((parsePersona({ ...ANNA_LIKE, name: '   ' }) as { error: string }).error), /name must be some words/);
  assert.match(String((parsePersona({ name: 'a', about: 'b', goal: 'c' }) as { error: string }).error), /settings is required/);
  assert.match(String((parsePersona({ ...ANNA_LIKE, colourFilter: 'sepia' }) as { error: string }).error), /colourFilter must be one of/);
  assert.match(String((parsePersona({ ...ANNA_LIKE, admin: true }) as { error: string }).error), /unknown field "admin"/);
  assert.deepEqual(parsePersona({ goal: '  Buy one thing. ' }, true), { persona: { goal: 'Buy one thing.' } });
});

test('an org lists the library, then its own; another org sees only the library', async () => {
  const made = await call('POST', '/v1/ai/personas', keyA, ANNA_LIKE);
  assert.equal(made.statusCode, 201, made.body);
  const p = made.json().aiPersona;
  assert.match(p.id, /^[0-9a-f-]{36}$/);
  assert.equal(p.builtIn, false);
  assert.equal(p.settingsText, 'font 130%, app language en-IN');

  const listA = (await call('GET', '/v1/ai/personas')).json().aiPersonas;
  assert.equal(listA.length, 11);
  assert.deepEqual(listA.slice(0, 10).map((x: { builtIn: boolean }) => x.builtIn), Array(10).fill(true), 'the library first');
  assert.equal(listA[10].name, 'Priya');
  assert.equal(listA[0].settingsText, 'font 130%, light theme, app language en-GB');

  const listB = (await call('GET', '/v1/ai/personas', keyB)).json().aiPersonas;
  assert.equal(listB.length, 10, 'RLS: org B never sees org A’s persona');
  assert.equal((await call('PATCH', `/v1/ai/personas/${p.id}`, keyB, { goal: 'x' })).statusCode, 404, 'nor edits it');
  assert.equal((await call('POST', `/v1/ai/personas/${p.id}/archive`, keyB)).statusCode, 404, 'nor archives it');
});

test('edit what was sent; a built-in cannot be edited; names are unique among live ones', async () => {
  const p = (await call('POST', '/v1/ai/personas', keyA, { ...ANNA_LIKE, name: 'Sam' })).json().aiPersona;
  const edited = await call('PATCH', `/v1/ai/personas/${p.id}`, keyA, { settings: { locale: 'en-IN', theme: 'dark' }, colourFilter: 'tritanopia' });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal(edited.json().aiPersona.about, ANNA_LIKE.about, 'what was not sent is kept');
  assert.equal(edited.json().aiPersona.settingsText, 'dark theme, app language en-IN');
  assert.equal(edited.json().aiPersona.colourFilter, 'tritanopia');
  const cleared = await call('PATCH', `/v1/ai/personas/${p.id}`, keyA, { colourFilter: null });
  assert.equal(cleared.json().aiPersona.colourFilter, undefined, 'null takes it off');

  const builtIn = await call('PATCH', '/v1/ai/personas/builtin:anna', keyA, { goal: 'x' });
  assert.equal(builtIn.statusCode, 400);
  assert.match(builtIn.json().error.message, /built-in persona cannot be changed/);

  const twin = await call('POST', '/v1/ai/personas', keyA, { ...ANNA_LIKE, name: 'sam' });
  assert.equal(twin.statusCode, 409);
  assert.match(twin.json().error.message, /already has the name "sam"/);
  assert.equal((await call('PATCH', `/v1/ai/personas/${p.id}`, keyA, {})).statusCode, 400, 'nothing to change');
});

test('archived, never deleted: it leaves the list, frees its name, and can be restored unless the name was taken', async () => {
  const p = (await call('POST', '/v1/ai/personas', keyA, { ...ANNA_LIKE, name: 'Robin' })).json().aiPersona;
  const archived = await call('POST', `/v1/ai/personas/${p.id}/archive`, keyA);
  assert.ok(archived.json().aiPersona.archivedAt);
  const live = (await call('GET', '/v1/ai/personas')).json().aiPersonas.map((x: { id: string }) => x.id);
  assert.ok(!live.includes(p.id));
  const all = (await call('GET', '/v1/ai/personas?archived=1')).json().aiPersonas.map((x: { id: string }) => x.id);
  assert.ok(all.includes(p.id), 'still there, for the findings that name it');

  const successor = await call('POST', '/v1/ai/personas', keyA, { ...ANNA_LIKE, name: 'Robin' });
  assert.equal(successor.statusCode, 201, 'the name is free once archived');
  const back = await call('POST', `/v1/ai/personas/${p.id}/restore`, keyA);
  assert.equal(back.statusCode, 409, 'two live Robins would make "run Robin" ambiguous');
  await call('POST', `/v1/ai/personas/${successor.json().aiPersona.id}/archive`, keyA);
  assert.equal((await call('POST', `/v1/ai/personas/${p.id}/restore`, keyA)).json().aiPersona.archivedAt, null);
  assert.equal((await call('POST', '/v1/ai/personas/not-a-uuid/archive', keyA)).statusCode, 404);
});
