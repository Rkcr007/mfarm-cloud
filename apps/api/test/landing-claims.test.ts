/**
 * The public page says only what the code does (2026-12-25).
 *
 * `/` is the first thing a stranger reads, before signing in, and until this test it carried the
 * design artifact's copy: an iOS tag, BUILD YOUR OWN, "compose a device from its spec", a version
 * `v2.4` the farm has never had, "Sessions last 12 hours" (the sign-in lasts SESSION_TTL_MS, seven
 * days; a device session is capped at 240 minutes) and "per-team usage" (there are no teams; usage
 * is per organisation). None of it was checked by anything.
 *
 * Asked of the SERVED page, not of the file on disk, and of the diagram `console.js` draws into it.
 *
 * Every assertion carries its own message. Without one, two of these HUNG instead of failing when
 * run against the old copy (Node 23.11, under this file's server; not reproduced outside it), and a
 * hung test is the #374 shape: no verdict until CI's limit.
 */
process.env.DATA_PLANE_PUBLIC_BASE = 'wss://console.example/dp';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { closePools } from '../src/db.ts';
import { SESSION_TTL_MS } from '../src/users.ts';

let app: FastifyInstance;
let landing = '';
let diagram = '';

before(async () => {
  app = await buildServer({ logger: false });
  const page = (await app.inject({ method: 'GET', url: '/' })).body;
  // The signed-out page ends where the console's shell begins.
  landing = page.slice(0, page.indexOf('<div id="console"'));
  const js = (await app.inject({ method: 'GET', url: '/console.js' })).body;
  diagram = js.slice(js.indexOf('function renderSigninDiagram'), js.indexOf('renderSigninDiagram();'));
});
after(async () => { await app.close(); await closePools(); });

/** What a reader sees: tags and comments out, whitespace collapsed. */
const visible = (html: string) => html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
/** The diagram's strings, without its comments (which say what the old copy was). */
const drawn = () => diagram.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, '');

describe('the public page claims nothing the farm cannot do', () => {
  test('the page and its diagram were found', () => {
    assert.ok(landing.includes('id="signin-form"') || landing.includes('signin'), 'no sign-in on /');
    assert.ok(diagram.length > 200, 'renderSigninDiagram not found in console.js');
  });

  test('no iOS: no device and no code path serves one', () => {
    assert.doesNotMatch(visible(landing), /\biOS\b|iPhone/i, 'the page offers iOS');
    assert.doesNotMatch(drawn(), /'iOS[^']*'|iPhone/, 'the diagram draws an iOS device');
  });

  test('no device is built or composed to a spec', () => {
    assert.doesNotMatch(visible(landing), /BUILD YOUR OWN|compose a device|from its spec/i, 'the page offers devices built to a spec');
    assert.doesNotMatch(drawn(), /BUILD DEVICES|built on demand|your spec/i, 'the diagram builds devices');
  });

  test('the sign-in length is the one the server keeps', () => {
    const days = SESSION_TTL_MS / 86_400_000;
    const m = visible(landing).match(/signed in for (\d+) days?/i);
    assert.ok(m, 'the sign-in card should say how long a sign-in lasts');
    assert.equal(Number(m[1]), days, `the page says ${m[1]} days; SESSION_TTL_MS is ${days}`);
    assert.doesNotMatch(visible(landing), /\d+ hours/, 'a length in hours that nothing keeps');
  });

  test('no invented version, no teams, no bill', () => {
    const text = visible(landing);
    assert.doesNotMatch(text, /\bv\d+\.\d+/, 'a version the farm never had');
    assert.doesNotMatch(text, /per-team|\bteams?\b/i, 'usage is per organisation; there are no teams');
    assert.doesNotMatch(text, /\bbilled\b|\bpay as you use\b/i, 'device time is metered; nothing bills it');
  });
});
