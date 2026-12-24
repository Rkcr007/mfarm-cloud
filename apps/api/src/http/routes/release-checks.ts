import type { FastifyInstance, FastifyRequest } from 'fastify';
import { withTenant } from '../../db.ts';
import { badRequest, forbidden } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { AppRefError, parseAppRef, resolveAppRef } from '../../appref.ts';
import { DEEP_LINK } from '../../ai/setup.ts';
import { queueAiRun } from '../../ai/queue.ts';
import { secureScreensOf } from '../../ai/runner.ts';
import { gateFor, readRun, runJson, type AiRouteOptions } from './ai.ts';

/**
 * THE RELEASE CHECK'S DOORS (ADR-0068, Arc P1-9 #307).
 *
 *   GET  /v1/ai/secure-screens              every app's listed screens
 *   PUT  /v1/ai/secure-screens/:package     { screens: [{ name, deepLink, shows? }] } — the whole list, in order
 *   POST /v1/ai/release-checks              { appId, region? } → 201, a `capture` run on that build
 *
 * The list is configuration, per app, so a new sensitive screen is an edit, not a deploy. Changing it
 * changes what every release check of the app judges: a person or a full key. Starting a check spends
 * nothing (no model is called), so an `automation` key may: it is what a release job in CI holds.
 */

export const SECURE_SCREENS_MAX = 30;

const PLATFORM = 'android';

function requireKeeper(req: FastifyRequest): { orgId: string; userId: string | null } {
  const { orgId } = requireTenant(req);
  const p = req.principal!;
  if (p.kind === 'tenant' && p.scope !== 'full') {
    throw forbidden('An `automation`-scope key cannot change which screens a release must keep secret. Use a `full` key, '
      + 'or set them from the console.');
  }
  return { orgId, userId: p.kind === 'user' ? p.userId : null };
}

function packageParam(raw: string): string {
  let ref;
  try { ref = parseAppRef(raw); } catch (err) {
    if (err instanceof AppRefError) throw badRequest(`"${raw.slice(0, 80)}" is not an app's package name.`);
    throw err;
  }
  if (ref.kind !== 'package' || ref.versionName !== null) throw badRequest(`"${raw.slice(0, 80)}" is not an app's package name.`);
  return ref.packageName;
}

interface ScreenBody { name: string; deepLink: string; shows?: string | null }

/** The list as a person sent it, checked, with the reason for the first thing wrong. */
export function screensOf(body: ScreenBody[]): Array<{ name: string; deepLink: string; shows: string | null }> {
  if (body.length > SECURE_SCREENS_MAX) throw badRequest(`At most ${SECURE_SCREENS_MAX} screens per app.`);
  const seen = new Set<string>();
  return body.map((s, i) => {
    const name = s.name.trim();
    const deepLink = s.deepLink.trim();
    const shows = s.shows?.trim() || null;
    if (!name) throw badRequest(`Screen ${i + 1} has no name.`);
    if (seen.has(name.toLowerCase())) throw badRequest(`"${name}" is listed twice.`);
    seen.add(name.toLowerCase());
    if (!DEEP_LINK.test(deepLink)) {
      throw badRequest(`"${name}": the deep link must be a URL with a scheme, like pantry://card. javascript:, file:, content: and intent: are refused.`);
    }
    return { name, deepLink, shows };
  });
}

export async function releaseCheckRoutes(app: FastifyInstance, opts: AiRouteOptions): Promise<void> {
  app.get('/ai/secure-screens', async (req) => {
    const { orgId } = requireTenant(req);
    const rows = await withTenant(orgId, async (c) => (await c.query<{ app_package: string; name: string; deep_link: string; shows: string | null }>(
      `SELECT app_package, name, deep_link, shows FROM secure_screens WHERE org_id = $1 AND platform = $2
        ORDER BY app_package, position`, [orgId, PLATFORM],
    )).rows);
    const apps = new Map<string, Array<{ name: string; deepLink: string; shows: string | null }>>();
    for (const r of rows) {
      const list = apps.get(r.app_package) ?? [];
      list.push({ name: r.name, deepLink: r.deep_link, shows: r.shows });
      apps.set(r.app_package, list);
    }
    return { apps: [...apps].map(([appPackage, screens]) => ({ appPackage, platform: PLATFORM, screens })) };
  });

  app.put<{ Params: { package: string }; Body: { screens: ScreenBody[] } }>('/ai/secure-screens/:package', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['screens'],
        properties: {
          screens: {
            type: 'array', maxItems: SECURE_SCREENS_MAX,
            items: {
              type: 'object', additionalProperties: false, required: ['name', 'deepLink'],
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 80 },
                deepLink: { type: 'string', minLength: 4, maxLength: 512 },
                shows: { type: ['string', 'null'], maxLength: 120 },
              },
            },
          },
        },
      },
    },
  }, async (req) => {
    const { orgId, userId } = requireKeeper(req);
    const pkg = packageParam(req.params.package);
    const screens = screensOf(req.body.screens);
    await withTenant(orgId, async (c) => {
      await c.query('DELETE FROM secure_screens WHERE org_id = $1 AND platform = $2 AND app_package = $3', [orgId, PLATFORM, pkg]);
      for (const [i, s] of screens.entries()) {
        await c.query(
          `INSERT INTO secure_screens (org_id, platform, app_package, name, deep_link, shows, position, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [orgId, PLATFORM, pkg, s.name, s.deepLink, s.shows, i, userId],
        );
      }
    });
    return { appPackage: pkg, platform: PLATFORM, screens };
  });

  app.post<{ Body: { appId: string; region?: string } }>('/ai/release-checks', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['appId'],
        properties: {
          appId: { type: 'string', minLength: 1, maxLength: 300 },
          region: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (req, reply) => {
    const { orgId } = requireTenant(req);
    const p = req.principal!;
    let ref;
    try { ref = parseAppRef(req.body.appId); } catch (err) {
      if (err instanceof AppRefError) throw badRequest(`appId: ${err.message}`);
      throw err;
    }
    const build = await withTenant(orgId, (c) => resolveAppRef(c, ref, PLATFORM));
    if (!build) throw badRequest(`No Android build matches "${req.body.appId.slice(0, 120)}" in this organisation's app library.`);
    const screens = await secureScreensOf(orgId, PLATFORM, build.packageName);
    if (!screens.length) {
      throw badRequest(`No sensitive screens are listed for ${build.packageName}, so there is nothing to check. `
        + 'List them first (PUT /v1/ai/secure-screens/:package, or AI settings in the console).');
    }
    const id = await queueAiRun(orgId, {
      prompt: `Release check: ${screens.length} sensitive screen${screens.length === 1 ? '' : 's'} of ${build.packageName} must refuse capture`,
      platform: PLATFORM,
      region: req.body.region ?? null,
      // The build itself, by id: a check is of THIS upload, never whichever is newest when it starts.
      appRef: build.id,
      createdBy: p.kind === 'user' ? p.userId : null,
      capture: { screens: screens.length },
    }, gateFor(opts, 'require'));
    return reply.code(201).send({ aiRun: runJson(await readRun(orgId, id)) });
  });
}
