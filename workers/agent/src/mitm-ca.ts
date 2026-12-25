/**
 * The MFARM capture CA (ADR-0079): one certificate authority per device host, made once, and the
 * leaf certificates the capture proxy presents to a device, made per hostname on first use.
 *
 * WHY openssl AND NOT A LIBRARY. Node can parse X.509 but cannot issue it, and the agent ships with
 * no dependency that can. `openssl` is on every device host (the lab: /usr/bin/openssl) and on every
 * CI runner. A host without it does not declare `network-capture`.
 *
 * THE KEY NEVER LEAVES THE HOST. The CA's private key is written 0600 under the agent's state
 * directory. Only the certificate goes to a guest, and only for a session that asked for capture;
 * every reset removes it again (a powerwash or a snapshot restore drops the guest's mounts).
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, chmod, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

function run(bin: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (c) => (c === 0 ? resolve(out.trim()) : reject(new Error(`${bin} ${args[0]} exited ${c}: ${err.trim()}`))));
    p.on('error', reject);
  });
}

export interface CaFiles {
  /** PEM, safe to hand to a guest. */
  certPem: string;
  /**
   * Android's file name for it, `<subject_hash_old>.0`: the system store is a directory of files
   * named by OpenSSL's OLD subject hash, and a certificate under any other name is never read.
   */
  androidName: string;
}

export class MitmCa {
  private readonly leaves = new Map<string, Promise<{ key: string; cert: string }>>();
  private files?: CaFiles;

  private readonly dir: string;
  private readonly openssl: string;

  constructor(dir: string, openssl = 'openssl') {
    this.dir = dir;
    this.openssl = openssl;
  }

  private get keyPath() { return join(this.dir, 'ca.key'); }
  private get certPath() { return join(this.dir, 'ca.pem'); }

  /** The CA, made on first call and reused after. */
  async ensure(): Promise<CaFiles> {
    if (this.files) return this.files;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const have = await stat(this.certPath).then(() => stat(this.keyPath)).then(() => true, () => false);
    if (!have) {
      const cnf = join(this.dir, 'ca.cnf');
      await writeFile(cnf, [
        '[req]', 'distinguished_name = dn', 'prompt = no', 'x509_extensions = v3_ca',
        '[dn]', 'CN = MFARM network capture CA', 'O = MFARM',
        '[v3_ca]', 'basicConstraints = critical,CA:TRUE', 'keyUsage = critical,keyCertSign,cRLSign',
        'subjectKeyIdentifier = hash', '',
      ].join('\n'));
      await run(this.openssl, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', this.keyPath], this.dir);
      await chmod(this.keyPath, 0o600);
      await run(this.openssl, ['req', '-new', '-x509', '-key', this.keyPath, '-out', this.certPath,
        '-days', '3650', '-sha256', '-config', cnf], this.dir);
      await rm(cnf, { force: true });
    }
    const certPem = await readFile(this.certPath, 'utf8');
    const hash = await run(this.openssl, ['x509', '-subject_hash_old', '-noout', '-in', this.certPath], this.dir);
    this.files = { certPem, androidName: `${hash.split('\n')[0]!.trim()}.0` };
    return this.files;
  }

  /** A leaf for `host`, signed by the CA. Cached for the life of the agent. */
  leaf(host: string): Promise<{ key: string; cert: string }> {
    const name = host.toLowerCase();
    let p = this.leaves.get(name);
    if (!p) {
      p = this.issue(name);
      this.leaves.set(name, p);
      p.catch(() => this.leaves.delete(name));
    }
    return p;
  }

  private async issue(host: string): Promise<{ key: string; cert: string }> {
    await this.ensure();
    const id = randomBytes(6).toString('hex');
    const base = join(this.dir, `leaf-${id}`);
    const san = isIP(host) ? `IP:${host}` : `DNS:${host}`;
    // A hostname that is not a plain label sequence never reaches openssl's config parser.
    if (!isIP(host) && !/^[a-z0-9*]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9-]+)*$/i.test(host)) {
      throw new Error(`not a hostname: ${JSON.stringify(host)}`);
    }
    await writeFile(`${base}.cnf`, [
      '[req]', 'distinguished_name = dn', 'prompt = no', '[dn]', `CN = ${host.slice(0, 64)}`,
      '[v3_leaf]', 'basicConstraints = critical,CA:FALSE', 'keyUsage = critical,digitalSignature',
      'extendedKeyUsage = serverAuth', `subjectAltName = ${san}`, '',
    ].join('\n'));
    try {
      await run(this.openssl, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${base}.key`], this.dir);
      await run(this.openssl, ['req', '-new', '-key', `${base}.key`, '-out', `${base}.csr`, '-config', `${base}.cnf`], this.dir);
      // 397 days: the longest a client accepts for a leaf, and a session lasts hours.
      await run(this.openssl, ['x509', '-req', '-in', `${base}.csr`, '-CA', this.certPath, '-CAkey', this.keyPath,
        '-set_serial', `0x${randomBytes(8).toString('hex')}`, '-days', '397', '-sha256',
        '-extfile', `${base}.cnf`, '-extensions', 'v3_leaf', '-out', `${base}.pem`], this.dir);
      const [key, cert] = await Promise.all([readFile(`${base}.key`, 'utf8'), readFile(`${base}.pem`, 'utf8')]);
      return { key, cert: cert + (this.files?.certPem ?? '') };
    } finally {
      await Promise.all(['key', 'csr', 'cnf', 'pem'].map((x) => rm(`${base}.${x}`, { force: true })));
    }
  }
}
