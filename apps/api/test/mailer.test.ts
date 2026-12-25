/**
 * The SMTP mailer (ADR-0076) against a small SMTP server written here, and the config that decides
 * whether mail is on. No network beyond loopback, and no database.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { formatMessage, parseSmtpUrl, SmtpMailer, FakeMailer } from '../src/mailer.ts';
import { parseConfig } from '../src/config.ts';

/** Speaks just enough SMTP to accept one message, and records the conversation. */
async function fakeSmtp(opts: { refuseRcpt?: boolean; offerStartTls?: boolean } = {}) {
  const lines: string[] = [];
  let data = '';
  const server = createServer((sock: Socket) => {
    let inData = false;
    let buf = '';
    sock.write('220 fake.test ESMTP\r\n');
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; sock.write('250 2.0.0 queued\r\n'); } else data += `${line}\r\n`;
          continue;
        }
        lines.push(line);
        const cmd = line.split(' ')[0]!.toUpperCase();
        if (cmd === 'EHLO') sock.write(`250-fake.test\r\n250-8BITMIME\r\n${opts.offerStartTls ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN\r\n`);
        else if (cmd === 'AUTH') sock.write('235 2.7.0 ok\r\n');
        else if (cmd === 'MAIL') sock.write('250 ok\r\n');
        else if (cmd === 'RCPT') sock.write(opts.refuseRcpt ? '550 5.1.1 no such user\r\n' : '250 ok\r\n');
        else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('502 no\r\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { port, lines, data: () => data, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const msg = { to: 'priya@example.test', subject: 'Reset your MFARM password', text: 'Line one\n.a line that starts with a dot\nhttps://farm.example.test/#reset=abc' };

describe('SMTP', () => {
  test('authenticates, sends one message with the envelope and headers right, and dot-stuffs the body', async () => {
    const srv = await fakeSmtp();
    try {
      const m = new SmtpMailer({ host: '127.0.0.1', port: srv.port, implicitTls: false, startTls: false,
        user: 'mailer', pass: 'p@ss', from: 'MFARM <noreply@farm.example.test>' });
      await m.send(msg);
      assert.ok(srv.lines.includes('MAIL FROM:<noreply@farm.example.test>'), srv.lines.join('\n'));
      assert.ok(srv.lines.includes('RCPT TO:<priya@example.test>'));
      const auth = srv.lines.find((l) => l.startsWith('AUTH PLAIN '))!;
      assert.equal(Buffer.from(auth.slice(11), 'base64').toString(), '\0mailer\0p@ss');
      const raw = srv.data();
      assert.match(raw, /^From: MFARM <noreply@farm\.example\.test>\r\n/m);
      assert.match(raw, /^Subject: Reset your MFARM password\r\n/m);
      const body = Buffer.from(raw.split('\r\n\r\n')[1]!.replace(/\r\n/g, ''), 'base64').toString('utf8');
      assert.equal(body, msg.text.replace(/\n/g, '\r\n'));
    } finally {
      await srv.close();
    }
  });

  test('a refused recipient is an error, not a silent success', async () => {
    const srv = await fakeSmtp({ refuseRcpt: true });
    try {
      const m = new SmtpMailer({ host: '127.0.0.1', port: srv.port, implicitTls: false, startTls: false, from: 'noreply@farm.example.test' });
      await assert.rejects(m.send(msg), /RCPT TO refused/);
    } finally {
      await srv.close();
    }
  });

  test('a server that cannot STARTTLS is refused before the password is sent', async () => {
    const srv = await fakeSmtp({ offerStartTls: false });
    try {
      const m = new SmtpMailer({ host: '127.0.0.1', port: srv.port, implicitTls: false, startTls: true,
        user: 'mailer', pass: 'secret', from: 'noreply@farm.example.test' });
      await assert.rejects(m.send(msg), /does not offer STARTTLS/);
      assert.ok(!srv.lines.some((l) => l.startsWith('AUTH')), 'the password crossed in clear');
    } finally {
      await srv.close();
    }
  });

  test('a line break in a header or an address is refused, never written', () => {
    assert.throws(() => formatMessage('a@b.test', { ...msg, subject: 'Hi\r\nBcc: x@y.test' }), /line break/);
    assert.throws(() => formatMessage('a@b.test', { ...msg, to: 'p@example.test\r\nBcc: x@y.test' }), /line break/);
    assert.throws(() => formatMessage('a@b.test', { ...msg, to: 'two@a.test, three@b.test' }), /one address/);
  });

  test('the URL forms', () => {
    assert.deepEqual(parseSmtpUrl('smtps://u%40x:p%2Fw@mail.example.test'),
      { host: 'mail.example.test', port: 465, implicitTls: true, startTls: false, user: 'u@x', pass: 'p/w' });
    assert.equal(parseSmtpUrl('smtp://mail.example.test').port, 587);
    assert.equal(parseSmtpUrl('smtp://mail.example.test').startTls, true);
    assert.equal(parseSmtpUrl('smtp://127.0.0.1:2525?starttls=off').startTls, false);
    assert.throws(() => parseSmtpUrl('http://mail.example.test'), /smtp/);
  });

  test('the fake mailer refuses what the real one would', async () => {
    await assert.rejects(new FakeMailer().send({ ...msg, subject: 'a\nb' }), /line break/);
  });
});

describe('config: mail and sign-up are off unless turned on', () => {
  const base = { NODE_ENV: 'test' } as NodeJS.ProcessEnv;
  const problems = (env: NodeJS.ProcessEnv): string[] => {
    try { parseConfig({ ...base, ...env }); return []; } catch (e) { return (e as { problems?: string[] }).problems ?? [String(e)]; }
  };

  test('the defaults: sign-up off, no mail', () => {
    const c = parseConfig(base);
    assert.equal(c.signupMode, 'off');
    assert.equal(c.mailConfigured, false);
    assert.equal(c.publicUrl, null);
  });

  test('open sign-up without mail is refused; mail without a sender or a link base is refused', () => {
    assert.ok(problems({ MFARM_SIGNUP: 'open' }).some((p) => /needs mail/.test(p)));
    assert.ok(problems({ MFARM_SIGNUP: 'sometimes' }).some((p) => /off \| invite \| open/.test(p)));
    assert.ok(problems({ SMTP_URL: 'smtps://u:p@mail.example.test' }).some((p) => /MAIL_FROM/.test(p)));
    assert.ok(problems({ SMTP_URL: 'smtps://u:p@mail.example.test', MAIL_FROM: 'a@b.test' }).some((p) => /MFARM_PUBLIC_URL/.test(p)));
    const ok = parseConfig({ ...base, MFARM_SIGNUP: 'open', SMTP_URL: 'smtps://u:p@mail.example.test', MAIL_FROM: 'a@b.test', MFARM_PUBLIC_URL: 'https://farm.example.test/' });
    assert.equal(ok.mailConfigured, true);
    assert.equal(ok.publicUrl, 'https://farm.example.test');
  });

  test('a bad SMTP_URL is reported without echoing its password', () => {
    const p = problems({ SMTP_URL: 'not a url with secretpassword', MAIL_FROM: 'a@b.test', MFARM_PUBLIC_URL: 'https://f.test' });
    assert.ok(p.length > 0);
    assert.ok(!p.join(' ').includes('secretpassword'), 'the SMTP password was echoed into a config error');
  });
});
