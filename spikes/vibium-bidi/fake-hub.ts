/**
 * SPIKE: a W3C hub with one fake Android device, to run Vibium through bridge.ts without a farm.
 * A real PNG (360x800) whose colour changes with every input, an Android page source, and a log of
 * every request on stdout, so what Vibium asks for and what reaches "the device" can be read.
 */
import { createServer } from 'node:http';
import { deflateSync, crc32 } from 'node:zlib';

const PORT = Number(process.env.FAKE_HUB_PORT ?? 4799);
const W = 360, H = 800;
let shade = 0;

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
function png(): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const row = Buffer.alloc(1 + W * 3);
  for (let x = 0; x < W; x++) { row[1 + x * 3] = (shade * 40) & 255; row[2 + x * 3] = 120; row[3 + x * 3] = 200; }
  const raw = Buffer.concat(Array.from({ length: H }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const SOURCE = `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">
<android.widget.FrameLayout class="android.widget.FrameLayout" bounds="[0,0][360,800]" displayed="true">
<android.widget.TextView class="android.widget.TextView" text="Welcome to Pantry" resource-id="dev.mfarm.bench:id/title" bounds="[20,40][340,90]" displayed="true"/>
<android.widget.EditText class="android.widget.EditText" text="" content-desc="Email" resource-id="dev.mfarm.bench:id/email" clickable="true" focusable="true" bounds="[20,120][340,180]" displayed="true"/>
<android.widget.Button class="android.widget.Button" text="Sign in" resource-id="dev.mfarm.bench:id/signin" clickable="true" bounds="[20,200][340,260]" displayed="true"/>
<android.widget.LinearLayout class="android.widget.LinearLayout" clickable="true" bounds="[0,300][360,360]" displayed="true">
<android.widget.TextView class="android.widget.TextView" text="Wi-Fi" bounds="[20,310][200,350]" displayed="true"/>
</android.widget.LinearLayout>
<android.widget.ImageButton class="android.widget.ImageButton" content-desc="Settings" clickable="true" bounds="[300,700][350,750]" displayed="true"/>
</android.widget.FrameLayout></hierarchy>`;

const send = (res: import('node:http').ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ value }));
};

createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const path = (req.url ?? '').replace(/^\/wd\/hub/, '');
    const auth = req.headers.authorization ?? '';
    const key = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString().split(':')[0] : '';
    console.log(JSON.stringify({ method: req.method, path, key: key ? `${key.slice(0, 4)}…` : null, body: body.slice(0, 600) }));
    if (!key) return send(res, 401, { error: 'invalid argument', message: 'no key' });
    if (req.method === 'POST' && path === '/session') {
      return send(res, 200, { sessionId: 'fake-0001', capabilities: { platformName: 'Android', 'appium:deviceName': 'fake-cf-1' } });
    }
    if (req.method === 'GET' && path.endsWith('/screenshot')) return send(res, 200, png());
    if (req.method === 'GET' && path.endsWith('/source')) return send(res, 200, SOURCE);
    if (req.method === 'POST' && path.endsWith('/actions')) { shade += 1; return send(res, 200, null); }
    if (req.method === 'DELETE') return send(res, 200, null);
    return send(res, 404, { error: 'unknown command', message: `fake hub: ${req.method} ${path}` });
  });
}).listen(PORT, '127.0.0.1', () => console.log(`fake hub on http://127.0.0.1:${PORT}/wd/hub`));
