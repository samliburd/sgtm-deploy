import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import net from 'node:net';

const MAX_CERT_CACHE = 500;
const SAFE_HOSTNAME_RE = /^[a-zA-Z0-9._:-]+$/;

function sanitizeHost(rawHost: string | undefined): string {
  const cleaned = (rawHost ?? 'localhost').replace(/:\d+$/, '').trim();
  if (!cleaned || !SAFE_HOSTNAME_RE.test(cleaned)) {
    return 'localhost';
  }
  return cleaned;
}

export class MitmCertificateAuthority {
  readonly certsDir: string;
  readonly caKeyPath: string;
  readonly caCertPath: string;
  readonly #cache = new Map<string, tls.SecureContext>();

  constructor(certsDir: string) {
    this.certsDir = certsDir;
    this.caKeyPath = path.join(certsDir, 'ca.key');
    this.caCertPath = path.join(certsDir, 'ca.crt');
    this.#ensureCa();
  }

  #ensureCa(): void {
    fs.mkdirSync(this.certsDir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.caKeyPath) && fs.existsSync(this.caCertPath)) {
      return;
    }

    const extPath = path.join(this.certsDir, 'ca-ext.cnf');
    fs.writeFileSync(
      extPath,
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = v3_ca',
        'prompt = no',
        '[dn]',
        'CN = sGTM Logs Local MITM CA',
        '[v3_ca]',
        'subjectKeyIdentifier = hash',
        'authorityKeyIdentifier = keyid:always,issuer',
        'basicConstraints = critical, CA:TRUE',
        'keyUsage = critical, digitalSignature, cRLSign, keyCertSign',
      ].join('\n'),
      'utf8',
    );

    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-new',
          '-nodes',
          '-newkey',
          'rsa:2048',
          '-sha256',
          '-days',
          '3650',
          '-keyout',
          this.caKeyPath,
          '-out',
          this.caCertPath,
          '-config',
          extPath,
        ],
        { stdio: 'pipe' },
      );
      fs.chmodSync(this.caKeyPath, 0o600);
      fs.chmodSync(this.caCertPath, 0o644);
    } finally {
      fs.rmSync(extPath, { force: true });
    }
  }

  getContextForHost(rawHost: string | undefined): tls.SecureContext {
    const host = sanitizeHost(rawHost);
    const cached = this.#cache.get(host);
    if (cached) return cached;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgtm-cert-'));
    try {
      const keyPath = path.join(tmpDir, 'leaf.key');
      const csrPath = path.join(tmpDir, 'leaf.csr');
      const crtPath = path.join(tmpDir, 'leaf.crt');
      const extPath = path.join(tmpDir, 'leaf.ext');

      const sanPrefix = net.isIP(host) ? 'IP' : 'DNS';
      fs.writeFileSync(
        extPath,
        [
          'basicConstraints=CA:FALSE',
          'keyUsage=digitalSignature,keyEncipherment',
          'extendedKeyUsage=serverAuth',
          `subjectAltName=${sanPrefix}:${host}`,
        ].join('\n'),
        'utf8',
      );

      execFileSync(
        'openssl',
        [
          'req',
          '-new',
          '-nodes',
          '-newkey',
          'rsa:2048',
          '-keyout',
          keyPath,
          '-out',
          csrPath,
          '-subj',
          `/CN=${host}`,
        ],
        { stdio: 'pipe' },
      );

      execFileSync(
        'openssl',
        [
          'x509',
          '-req',
          '-in',
          csrPath,
          '-CA',
          this.caCertPath,
          '-CAkey',
          this.caKeyPath,
          '-CAcreateserial',
          '-out',
          crtPath,
          '-days',
          '365',
          '-sha256',
          '-extfile',
          extPath,
        ],
        { stdio: 'pipe' },
      );

      const ctx = tls.createSecureContext({
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(crtPath),
      });

      if (this.#cache.size >= MAX_CERT_CACHE) {
        const oldestKey = this.#cache.keys().next().value;
        if (oldestKey !== undefined) {
          this.#cache.delete(oldestKey);
        }
      }
      this.#cache.set(host, ctx);
      return ctx;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
