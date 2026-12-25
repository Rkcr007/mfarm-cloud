import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { randomUUID } from 'node:crypto';

/**
 * OUTGOING MAIL (ADR-0076): the one way the farm reaches a person who is not signed in.
 *
 * A mail is a password-reset link, an address check after sign-up, an invitation, or a notice that
 * somebody tried to sign up with an address that already has an account. Nothing else is sent.
 *
 * PLUGGABLE, AND OFF UNLESS CONFIGURED. `Mailer` is the interface. The farm builds an SMTP mailer
 * from `SMTP_URL` (on `node:net` and `node:tls`, no dependency), and nothing at all without it: every
 * route that would send mail then answers 404 and the console hides its link. An HTTP provider
 * (an API that takes a JSON message) is one more class with the same `send`. Tests inject a fake.
 */

export interface MailMessage {
  to: string;
  subject: string;
  /** Plain text. No HTML: every mail here is a sentence and a link. */
  text: string;
}

export interface Mailer {
  /** Resolves when the server accepted the message for delivery; rejects otherwise. */
  send(msg: MailMessage): Promise<void>;
}

/** A header value may not carry a line break: it would start a header (or a body) of the sender's choosing. */
function headerSafe(v: string, what: string): string {
  if (/[\r\n]/.test(v)) throw new Error(`mail ${what} contains a line break`);
  return v;
}

/** An address as SMTP's envelope takes it: one mailbox, no brackets, spaces or line breaks. */
function envelopeAddress(v: string, what: string): string {
  const s = headerSafe(v, what).trim();
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(s)) throw new Error(`mail ${what} is not one address`);
  return s;
}

/** The address inside `Name <a@b>` or a bare `a@b`. */
function addressOf(from: string): string {
  const m = /<([^>]+)>\s*$/.exec(from);
  return (m ? m[1]! : from).trim();
}

/** RFC 5322 message, body base64 so any UTF-8 survives a 7-bit relay. */
export function formatMessage(from: string, msg: MailMessage, now = new Date()): string {
  const domain = addressOf(from).split('@')[1] ?? 'localhost';
  const body = Buffer.from(msg.text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  headerSafe(msg.subject, 'subject');
  const subject = /^[\x20-\x7e]*$/.test(msg.subject)
    ? msg.subject
    : `=?UTF-8?B?${Buffer.from(msg.subject, 'utf8').toString('base64')}?=`;
  return [
    `From: ${headerSafe(from, 'from')}`,
    `To: ${envelopeAddress(msg.to, 'recipient')}`,
    `Subject: ${headerSafe(subject, 'subject')}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    'Auto-Submitted: auto-generated',
    '',
    body,
  ].join('\r\n');
}

export interface SmtpOptions {
  host: string;
  port: number;
  /** `smtps:` — TLS from the first byte (465). */
  implicitTls: boolean;
  /** `smtp:` — upgrade with STARTTLS (587) before AUTH; refused if the server cannot. */
  startTls: boolean;
  user?: string;
  pass?: string;
  from: string;
  /** Whole conversation, connect to QUIT. */
  timeoutMs?: number;
  /** Tests only: accept a self-signed certificate. */
  rejectUnauthorized?: boolean;
}

/**
 * `smtps://user:pass@host:465` or `smtp://user:pass@host:587`. A `smtp:` URL must use STARTTLS: the
 * password and every reset link would otherwise cross the network in clear. `?starttls=off` exists
 * for a relay on the same machine and for tests, and config refuses it in production.
 */
export function parseSmtpUrl(raw: string): Omit<SmtpOptions, 'from'> {
  const u = new URL(raw);
  if (u.protocol !== 'smtp:' && u.protocol !== 'smtps:') throw new Error('SMTP_URL must start smtp:// or smtps://');
  if (!u.hostname) throw new Error('SMTP_URL has no host');
  const implicitTls = u.protocol === 'smtps:';
  const starttlsParam = u.searchParams.get('starttls');
  if (starttlsParam !== null && starttlsParam !== 'off') throw new Error('SMTP_URL ?starttls may only be "off"');
  return {
    host: u.hostname,
    port: u.port ? Number(u.port) : implicitTls ? 465 : 587,
    implicitTls,
    startTls: !implicitTls && starttlsParam !== 'off',
    user: u.username ? decodeURIComponent(u.username) : undefined,
    pass: u.password ? decodeURIComponent(u.password) : undefined,
  };
}

/** Reads SMTP replies off a socket: one reply may be several `250-` lines ending in a `250 ` one. */
class ReplyReader {
  private buf = '';
  private waiting: Array<(r: { code: number; text: string }) => void> = [];
  private lines: string[] = [];
  private failed: Error | null = null;
  private failWaiters: Array<(e: Error) => void> = [];

  attach(sock: Socket | TLSSocket): void {
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => { this.buf += d; this.drain(); });
  }

  fail(e: Error): void {
    this.failed = e;
    for (const f of this.failWaiters.splice(0)) f(e);
    this.waiting = [];
  }

  private drain(): void {
    let i;
    while ((i = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      this.lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const text = this.lines.join('\n');
        this.lines = [];
        const w = this.waiting.shift();
        this.failWaiters.shift();
        if (w) w({ code: Number(line.slice(0, 3)), text });
      }
    }
  }

  next(): Promise<{ code: number; text: string }> {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => { this.waiting.push(resolve); this.failWaiters.push(reject); });
  }
}

export class SmtpMailer implements Mailer {
  private readonly o: SmtpOptions;
  constructor(o: SmtpOptions) { this.o = o; }

  async send(msg: MailMessage): Promise<void> {
    const o = this.o;
    const to = envelopeAddress(msg.to, 'recipient');
    const from = envelopeAddress(addressOf(o.from), 'sender');
    const data = formatMessage(o.from, msg)
      // Dot-stuffing (RFC 5321 4.5.2): a line that starts with "." gets another.
      .replace(/(^|\r\n)\./g, '$1..');

    let sock: Socket | TLSSocket = o.implicitTls
      ? tlsConnect({ host: o.host, port: o.port, servername: o.host, rejectUnauthorized: o.rejectUnauthorized ?? true })
      : netConnect({ host: o.host, port: o.port });
    let reader = new ReplyReader();
    reader.attach(sock);
    const timer = setTimeout(() => {
      reader.fail(new Error('SMTP timed out'));
      sock.destroy();
    }, o.timeoutMs ?? 20_000);
    const onError = (e: Error) => reader.fail(e);
    sock.on('error', onError);
    sock.on('close', () => reader.fail(new Error('SMTP connection closed')));

    const expect = async (want: number, what: string) => {
      const r = await reader.next();
      if (Math.floor(r.code / 100) !== Math.floor(want / 100)) {
        throw new Error(`SMTP ${what} refused: ${r.text.split('\n').pop()}`);
      }
      return r;
    };
    const say = async (line: string, want: number, what: string) => {
      sock.write(`${line}\r\n`);
      return expect(want, what);
    };

    try {
      await expect(220, 'greeting');
      const ehloName = from.split('@')[1] ?? 'localhost';
      let ehlo = await say(`EHLO ${ehloName}`, 250, 'EHLO');
      if (o.startTls) {
        if (!/^\d{3}[- ]STARTTLS\b/im.test(ehlo.text)) throw new Error('SMTP server does not offer STARTTLS');
        await say('STARTTLS', 220, 'STARTTLS');
        const plain = sock as Socket;
        plain.removeAllListeners('data');
        plain.removeAllListeners('close');
        plain.removeListener('error', onError);
        sock = tlsConnect({ socket: plain, servername: o.host, rejectUnauthorized: o.rejectUnauthorized ?? true });
        reader = new ReplyReader();
        reader.attach(sock);
        sock.on('error', (e) => reader.fail(e));
        sock.on('close', () => reader.fail(new Error('SMTP connection closed')));
        await new Promise<void>((resolve, reject) => {
          (sock as TLSSocket).once('secureConnect', () => resolve());
          sock.once('error', reject);
        });
        ehlo = await say(`EHLO ${ehloName}`, 250, 'EHLO');
      }
      if (o.user) {
        const token = Buffer.from(`\0${o.user}\0${o.pass ?? ''}`, 'utf8').toString('base64');
        await say(`AUTH PLAIN ${token}`, 235, 'AUTH');
      }
      await say(`MAIL FROM:<${from}>`, 250, 'MAIL FROM');
      await say(`RCPT TO:<${to}>`, 250, 'RCPT TO');
      await say('DATA', 354, 'DATA');
      sock.write(data.endsWith('\r\n') ? data : `${data}\r\n`);
      await say('.', 250, 'message');
      sock.write('QUIT\r\n');
    } finally {
      clearTimeout(timer);
      sock.end();
    }
  }
}

/** The mailer the farm's config describes, or null when no mail is configured. */
export function mailerFromEnv(env: NodeJS.ProcessEnv = process.env): Mailer | null {
  const url = env.SMTP_URL?.trim();
  const from = env.MAIL_FROM?.trim();
  if (!url || !from) return null;
  return new SmtpMailer({ ...parseSmtpUrl(url), from });
}

/** Records what would have been sent. For tests, and for nothing else. */
export class FakeMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  private waiters: Array<(m: MailMessage) => void> = [];
  async send(msg: MailMessage): Promise<void> {
    headerSafe(msg.subject, 'subject');
    envelopeAddress(msg.to, 'recipient');
    this.sent.push(msg);
    for (const w of this.waiters.splice(0)) w(msg);
  }
  /** Mails sent to this address, oldest first. */
  to(address: string): MailMessage[] {
    return this.sent.filter((m) => m.to.toLowerCase() === address.toLowerCase());
  }
}
