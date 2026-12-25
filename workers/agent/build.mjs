/**
 * Build the tarball `@mfarm/agent` publishes (`npm pack` / `npm publish` run this as `prepack`).
 *
 * The agent is run from source in this repo (`npm start`), on Node's type stripping, and imports
 * `@mfarm/protocol`, a private workspace package of raw TypeScript. Neither survives a publish:
 * a stranger's Node may not strip types, and `@mfarm/protocol` is on no registry. So:
 *
 *   1. STAGE. `src/` is copied to `.build/src/`, and `packages/protocol/src/` to
 *      `.build/src/protocol/`. Every `from '@mfarm/protocol'` in the staged copy becomes a relative
 *      import of `./protocol/index.ts` at the right depth. The repo's sources are never edited.
 *   2. COMPILE with `tsconfig.build.json` into `dist/`. `dist/index.js` is the entry, so
 *      `pairing.ts`'s `../package.json` still finds THIS package's version.
 *   3. SHEBANG `#!/usr/bin/env node` onto `dist/index.js`, the `mfarm-agent` bin.
 *   4. CHECK that no emitted file still names `@mfarm/protocol` or imports a `.ts` file. Both would
 *      install cleanly and die on first run with ERR_MODULE_NOT_FOUND.
 *
 * Runtime dependencies stay real dependencies (`werift`, `ws`). The agent is not zero-dependency
 * the way the CLI is: it is a WebRTC peer, and werift is that peer.
 */
import { cp, mkdir, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const STAGE = join(HERE, '.build', 'src');
const DIST = join(HERE, 'dist');
const PROTOCOL = join(HERE, '..', '..', 'packages', 'protocol', 'src');
const SHEBANG = '#!/usr/bin/env node';

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p)); else out.push(p);
  }
  return out;
}

// npm packs only the package directory, so the licence is a copy of the root one; a copy that
// disagrees with the original is worse than none, so it is compared, not trusted.
const [rootLicence, mine] = await Promise.all([
  readFile(join(HERE, '..', '..', 'LICENSE'), 'utf8'),
  readFile(join(HERE, 'LICENSE'), 'utf8'),
]);
if (rootLicence !== mine) throw new Error('workers/agent/LICENSE has drifted from the repo-root LICENSE; copy the root one over it.');

await rm(join(HERE, '.build'), { recursive: true, force: true });
await rm(DIST, { recursive: true, force: true });
await cp(join(HERE, 'src'), STAGE, { recursive: true });
await mkdir(join(STAGE, 'protocol'), { recursive: true });
await cp(PROTOCOL, join(STAGE, 'protocol'), { recursive: true });

let rewritten = 0;
for (const file of await walk(STAGE)) {
  if (!file.endsWith('.ts') || file.startsWith(join(STAGE, 'protocol') + sep)) continue;
  const src = await readFile(file, 'utf8');
  let rel = relative(dirname(file), join(STAGE, 'protocol', 'index.ts')).split(sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  const out = src.replace(/(from\s+)(['"])@mfarm\/protocol\2/g, (_m, f, q) => { rewritten++; return `${f}${q}${rel}${q}`; });
  if (out !== src) await writeFile(file, out);
}
if (rewritten === 0) throw new Error('no @mfarm/protocol import was rewritten: did the agent stop using it, or the import change shape?');

execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { stdio: 'inherit', cwd: HERE });

const entry = join(DIST, 'index.js');
const js = await readFile(entry, 'utf8');
await writeFile(entry, `${SHEBANG}\n${js.startsWith('#!') ? js.slice(js.indexOf('\n') + 1) : js}`);
await chmod(entry, 0o755);

const bad = [];
for (const file of await walk(DIST)) {
  if (!file.endsWith('.js')) continue;
  const text = await readFile(file, 'utf8');
  if (/from\s+['"]@mfarm\/protocol['"]|import\(\s*['"]@mfarm\/protocol['"]/.test(text)) bad.push(`${relative(HERE, file)} imports @mfarm/protocol`);
  if (/from\s+['"]\.[^'"]*\.ts['"]/.test(text)) bad.push(`${relative(HERE, file)} imports a .ts file`);
}
if (bad.length) throw new Error(`dist/ would not run outside this repo:\n  ${bad.join('\n  ')}`);

await rm(join(HERE, '.build'), { recursive: true, force: true });
console.log(`built dist/ — ${rewritten} @mfarm/protocol imports vendored; dist/index.js is the mfarm-agent bin`);
