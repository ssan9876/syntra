import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SshKeyError,
  ed25519Blob,
  encodeKrl,
  fingerprint,
  parseCertificate,
  parseKrl,
  parsePublicKey,
  publicKeyLine,
  signCertificate,
  sshString,
} from './openssh.js';

/** Whether a real ssh-keygen is on PATH. The real-tool checks skip without it. */
const sshKeygen = (() => {
  const probe = spawnSync('ssh-keygen', ['-?'], { encoding: 'utf8' });
  return probe.error === undefined;
})();

const dir = mkdtempSync(join(tmpdir(), 'syntra-ssh-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function caKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicBlob: ed25519Blob(publicKey) };
}

function userKeyLine(): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  return publicKeyLine(ed25519Blob(publicKey), 'jdoe@laptop');
}

function issue(ca = caKeys(), overrides: Partial<Parameters<typeof signCertificate>[0]> = {}) {
  const subject = parsePublicKey(userKeyLine());
  const validAfter = new Date('2026-12-06T10:00:00Z');
  const blob = signCertificate(
    {
      subject,
      serial: 4242n,
      keyId: 'jdoe:0e514d5c-1111-2222-3333-444455556666',
      principals: ['jdoe', 'deploy'],
      validAfter,
      validBefore: new Date(validAfter.getTime() + 8 * 3600_000),
      extensions: ['permit-pty'],
      sourceAddresses: [],
      nonce: randomBytes(32),
      ...overrides,
    },
    ca,
  );
  return { blob, subject, ca };
}

describe('parsePublicKey', () => {
  it('reads an Ed25519 public key line and its fingerprint', () => {
    const line = userKeyLine();
    const key = parsePublicKey(`  ${line}\n`);
    expect(key.type).toBe('ssh-ed25519');
    expect(key.comment).toBe('jdoe@laptop');
    expect(fingerprint(key.blob)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it('reads RSA and ECDSA keys', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' }) as { n: string; e: string };
    const mpint = (b64: string) => {
      const raw = Buffer.from(b64, 'base64url');
      return raw[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), raw]) : raw;
    };
    const rsaBlob = Buffer.concat([sshString('ssh-rsa'), sshString(mpint(rsa.e)), sshString(mpint(rsa.n))]);
    expect(parsePublicKey(`ssh-rsa ${rsaBlob.toString('base64')}`).type).toBe('ssh-rsa');

    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(ec.x, 'base64url'), Buffer.from(ec.y, 'base64url')]);
    const ecBlob = Buffer.concat([sshString('ecdsa-sha2-nistp256'), sshString('nistp256'), sshString(point)]);
    expect(parsePublicKey(`ecdsa-sha2-nistp256 ${ecBlob.toString('base64')} me`).type).toBe('ecdsa-sha2-nistp256');
  });

  it('refuses a private key, a certificate, DSA, a short RSA key and a mismatched blob', () => {
    const code = (input: string) => {
      try {
        parsePublicKey(input);
        return 'parsed';
      } catch (err) {
        return err instanceof SshKeyError ? err.code : 'other';
      }
    };
    // Built at run time, so the source holds no key-shaped block.
    const armour = (edge: string) => `-----${edge} OPENSSH ${'PRIVATE'} KEY-----`;
    expect(code(`${armour('BEGIN')}\nnot-a-key\n${armour('END')}`)).toBe('private_key');
    const { blob } = issue();
    expect(code(`ssh-ed25519-cert-v01@openssh.com ${blob.toString('base64')}`)).toBe('certificate');
    expect(code('ssh-dss AAAAB3NzaC1kc3MAAACBAP')).toBe('unsupported_type');
    const shortRsa = Buffer.concat([sshString('ssh-rsa'), sshString(Buffer.from([1, 0, 1])), sshString(randomBytes(128))]);
    expect(code(`ssh-rsa ${shortRsa.toString('base64')}`)).toBe('weak_key');
    const ed = parsePublicKey(userKeyLine());
    expect(code(`ecdsa-sha2-nistp256 ${ed.blob.toString('base64')}`)).toBe('malformed');
    expect(code(`ssh-ed25519 ${Buffer.concat([ed.blob, Buffer.from([0])]).toString('base64')}`)).toBe('malformed');
    expect(code('hello')).toBe('not_a_public_key');
    expect(code(`${userKeyLine()}\n${userKeyLine()}`)).toBe('not_a_public_key');
  });
});

describe('signCertificate', () => {
  it('writes a user certificate its own parser reads back, with a valid signature', () => {
    const { blob, subject, ca } = issue(caKeys(), { sourceAddresses: ['10.0.0.0/8', '192.168.1.10/32'], extensions: ['permit-pty', 'permit-agent-forwarding'] });
    const cert = parseCertificate(blob);
    expect(cert.certType).toBe('ssh-ed25519-cert-v01@openssh.com');
    expect(cert.type).toBe(1);
    expect(cert.serial).toBe(4242n);
    expect(cert.keyId).toBe('jdoe:0e514d5c-1111-2222-3333-444455556666');
    expect(cert.principals).toEqual(['jdoe', 'deploy']);
    expect(cert.validBefore - cert.validAfter).toBe(8n * 3600n);
    expect(cert.criticalOptions).toEqual({ 'source-address': '10.0.0.0/8,192.168.1.10/32' });
    // Sorted by name, as PROTOCOL.certkeys requires.
    expect(cert.extensions).toEqual(['permit-agent-forwarding', 'permit-pty']);
    expect(cert.subjectBlob.equals(subject.blob)).toBe(true);
    expect(cert.caBlob.equals(ca.publicBlob)).toBe(true);
    expect(cert.signatureValid).toBe(true);
  });

  it('fails the signature check when one byte changes', () => {
    const { blob } = issue();
    const tampered = Buffer.from(blob);
    // Inside the key id.
    const at = tampered.indexOf(Buffer.from('jdoe:'));
    tampered[at] = 'k'.charCodeAt(0);
    expect(parseCertificate(tampered).signatureValid).toBe(false);
  });

  it.skipIf(!sshKeygen)('is read by ssh-keygen -L', () => {
    const { blob } = issue(caKeys(), { sourceAddresses: ['10.0.0.0/8'], extensions: ['permit-pty', 'permit-port-forwarding'] });
    const file = join(dir, 'id_ed25519-cert.pub');
    writeFileSync(file, `${publicKeyLine(blob, '')}\n`);
    const out = spawnSync('ssh-keygen', ['-L', '-f', file], { encoding: 'utf8' });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('ssh-ed25519-cert-v01@openssh.com user certificate');
    expect(out.stdout).toContain('Key ID: "jdoe:0e514d5c-1111-2222-3333-444455556666"');
    expect(out.stdout).toContain('Serial: 4242');
    expect(out.stdout).toMatch(/Principals:\s+jdoe\s+deploy/);
    expect(out.stdout).toMatch(/source-address 10\.0\.0\.0\/8/);
    expect(out.stdout).toContain('permit-port-forwarding');
    expect(out.stdout).toContain('permit-pty');
    expect(out.stdout).not.toContain('permit-agent-forwarding');
    expect(out.stdout).not.toContain('permit-user-rc');
  });
});

describe('encodeKrl', () => {
  it('round-trips serials per CA', () => {
    const a = caKeys();
    const b = caKeys();
    const krl = parseKrl(
      encodeKrl({
        version: 7n,
        generatedAt: new Date(),
        comment: 'syntra',
        revoked: [
          { caBlob: a.publicBlob, serials: [3n, 1n, 3n] },
          { caBlob: b.publicBlob, serials: [] },
        ],
      }),
    );
    expect(krl.version).toBe(7n);
    expect(krl.comment).toBe('syntra');
    expect(krl.revoked).toHaveLength(1);
    expect(krl.revoked[0]!.caBlob.equals(a.publicBlob)).toBe(true);
    expect(krl.revoked[0]!.serials).toEqual([1n, 3n]);
  });

  it.skipIf(!sshKeygen)('revokes exactly the listed serial for ssh-keygen -Q', () => {
    const ca = caKeys();
    const revoked = issue(ca, { serial: 11n });
    const kept = issue(ca, { serial: 12n });
    const krlFile = join(dir, 'revoked_keys');
    writeFileSync(krlFile, encodeKrl({ version: 1n, generatedAt: new Date(), comment: '', revoked: [{ caBlob: ca.publicBlob, serials: [11n] }] }));
    const check = (blob: Buffer, name: string) => {
      const file = join(dir, name);
      writeFileSync(file, `${publicKeyLine(blob, '')}\n`);
      return spawnSync('ssh-keygen', ['-Q', '-f', krlFile, file], { encoding: 'utf8' });
    };
    const r = check(revoked.blob, 'revoked-cert.pub');
    expect(r.stdout).toContain('REVOKED');
    expect(r.status).not.toBe(0);
    const k = check(kept.blob, 'kept-cert.pub');
    expect(k.stdout).toContain('ok');
    expect(k.status).toBe(0);
  });
});
