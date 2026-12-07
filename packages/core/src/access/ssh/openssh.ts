import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

/**
 * OpenSSH wire formats: public keys, user certificates (PROTOCOL.certkeys)
 * and key revocation lists (PROTOCOL.krl). Encoded and signed here with
 * node:crypto; nothing shells out to ssh-keygen.
 *
 * Only what Syntra issues: user certificates signed by an Ed25519 CA.
 */

/** A user certificate. PROTOCOL.certkeys: SSH2_CERT_TYPE_USER. */
const CERT_TYPE_USER = 1;

/** The subject key types a certificate can be issued for, and the certificate type for each. */
export const CERT_TYPE_FOR_KEY: Readonly<Record<string, string>> = {
  'ssh-ed25519': 'ssh-ed25519-cert-v01@openssh.com',
  'ecdsa-sha2-nistp256': 'ecdsa-sha2-nistp256-cert-v01@openssh.com',
  'ecdsa-sha2-nistp384': 'ecdsa-sha2-nistp384-cert-v01@openssh.com',
  'ecdsa-sha2-nistp521': 'ecdsa-sha2-nistp521-cert-v01@openssh.com',
  'ssh-rsa': 'ssh-rsa-cert-v01@openssh.com',
  'sk-ssh-ed25519@openssh.com': 'sk-ssh-ed25519-cert-v01@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com': 'sk-ecdsa-sha2-nistp256-cert-v01@openssh.com',
};

/** The shortest RSA modulus accepted for a subject key. */
const MIN_RSA_BITS = 2048;

const ECDSA_POINT_LENGTH: Readonly<Record<string, number>> = {
  nistp256: 65,
  nistp384: 97,
  nistp521: 133,
};

export class SshKeyError extends Error {
  constructor(
    readonly code:
      | 'private_key'
      | 'certificate'
      | 'not_a_public_key'
      | 'unsupported_type'
      | 'malformed'
      | 'weak_key',
    message: string,
  ) {
    super(message);
    this.name = 'SshKeyError';
  }
}

// ---- wire encoding ---------------------------------------------------------

export function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

export function u64(value: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt.asUintN(64, value));
  return out;
}

/** An SSH `string`: a uint32 length, then the bytes. */
export function sshString(value: Buffer | string): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([u32(bytes.length), bytes]);
}

/** Reads SSH wire values from a buffer, refusing to read past its end. */
export class SshReader {
  private offset = 0;
  constructor(private readonly buffer: Buffer) {}

  get done(): boolean {
    return this.offset === this.buffer.length;
  }

  /** Bytes read so far. */
  get position(): number {
    return this.offset;
  }

  private take(length: number): Buffer {
    if (length < 0 || this.offset + length > this.buffer.length) {
      throw new SshKeyError('malformed', 'Key data ends early.');
    }
    const out = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }

  byte(): number {
    return this.take(1)[0]!;
  }

  u32(): number {
    return this.take(4).readUInt32BE(0);
  }

  u64(): bigint {
    return this.take(8).readBigUInt64BE(0);
  }

  bytes(): Buffer {
    return this.take(this.u32());
  }

  text(): string {
    return this.bytes().toString('utf8');
  }

  rest(): Buffer {
    return this.take(this.buffer.length - this.offset);
  }
}

// ---- public keys -----------------------------------------------------------

export interface SshPublicKey {
  /** e.g. `ssh-ed25519`. */
  type: string;
  /** The wire blob: the type string, then the key's own fields. */
  blob: Buffer;
  comment: string;
}

/** `SHA256:<base64 without padding>`, as `ssh-keygen -l` prints it. */
export function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** Bits in an SSH mpint, ignoring a leading zero byte. */
function mpintBits(value: Buffer): number {
  let start = 0;
  while (start < value.length && value[start] === 0) start += 1;
  if (start === value.length) return 0;
  return (value.length - start - 1) * 8 + (32 - Math.clz32(value[start]!));
}

/** Checks the key's own fields for its type, so a malformed blob is never signed into a certificate. */
function checkKeyFields(type: string, reader: SshReader): void {
  switch (type) {
    case 'ssh-ed25519': {
      if (reader.bytes().length !== 32) throw new SshKeyError('malformed', 'Ed25519 key is not 32 bytes.');
      break;
    }
    case 'sk-ssh-ed25519@openssh.com': {
      if (reader.bytes().length !== 32) throw new SshKeyError('malformed', 'Ed25519 key is not 32 bytes.');
      reader.text();
      break;
    }
    case 'ssh-rsa': {
      const exponent = reader.bytes();
      const modulus = reader.bytes();
      if (exponent.length === 0) throw new SshKeyError('malformed', 'RSA exponent missing.');
      const bits = mpintBits(modulus);
      if (bits < MIN_RSA_BITS) {
        throw new SshKeyError('weak_key', `RSA key is ${bits} bits. Use at least ${MIN_RSA_BITS}, or an Ed25519 key.`);
      }
      break;
    }
    case 'ecdsa-sha2-nistp256':
    case 'ecdsa-sha2-nistp384':
    case 'ecdsa-sha2-nistp521':
    case 'sk-ecdsa-sha2-nistp256@openssh.com': {
      const curve = reader.text();
      const expected = type.startsWith('sk-') ? 'nistp256' : type.slice('ecdsa-sha2-'.length);
      if (curve !== expected) throw new SshKeyError('malformed', 'ECDSA curve does not match the key type.');
      const point = reader.bytes();
      if (point.length !== ECDSA_POINT_LENGTH[curve] || point[0] !== 4) {
        throw new SshKeyError('malformed', 'ECDSA point is not valid.');
      }
      if (type.startsWith('sk-')) reader.text();
      break;
    }
    default:
      throw new SshKeyError('unsupported_type', `Key type ${type} is not supported.`);
  }
  if (!reader.done) throw new SshKeyError('malformed', 'Key has trailing data.');
}

/**
 * Parses one line of an OpenSSH public key file: `<type> <base64> [comment]`.
 *
 * Refuses a private key (with its own error, so the portal can say so), a
 * certificate, DSA, RSA under 2048 bits, and anything that does not decode
 * to exactly the fields its type has.
 */
export function parsePublicKey(input: string): SshPublicKey {
  const text = input.trim();
  if (/PRIVATE KEY/.test(text)) {
    throw new SshKeyError('private_key', 'That is a private key. Paste the public key, the file ending in .pub.');
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length !== 1) throw new SshKeyError('not_a_public_key', 'Paste exactly one public key line.');
  const parts = lines[0]!.trim().split(/\s+/);
  if (parts.length < 2) throw new SshKeyError('not_a_public_key', 'Not an OpenSSH public key.');
  const [type, encoded, ...rest] = parts as [string, string, ...string[]];
  if (type.includes('-cert-v01@openssh.com')) {
    throw new SshKeyError('certificate', 'That is a certificate. Paste the public key it was made for.');
  }
  if (!(type in CERT_TYPE_FOR_KEY)) {
    throw new SshKeyError('unsupported_type', `Key type ${type} is not supported. Use ssh-ed25519.`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length > 4096) {
    throw new SshKeyError('not_a_public_key', 'Not an OpenSSH public key.');
  }
  const blob = Buffer.from(encoded, 'base64');
  const reader = new SshReader(blob);
  const blobType = reader.text();
  if (blobType !== type) throw new SshKeyError('malformed', 'Key type does not match the key data.');
  checkKeyFields(type, reader);
  return { type, blob, comment: rest.join(' ') };
}

/** An Ed25519 public key's wire blob, from a node KeyObject. */
export function ed25519Blob(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: 'jwk' }) as { kty?: string; crv?: string; x?: string };
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.x) throw new Error('not an Ed25519 public key');
  return Buffer.concat([sshString('ssh-ed25519'), sshString(Buffer.from(jwk.x, 'base64url'))]);
}

/** `ssh-ed25519 <base64> <comment>`, a line for `TrustedUserCAKeys` or `authorized_keys`. */
export function publicKeyLine(blob: Buffer, comment: string): string {
  const type = new SshReader(blob).text();
  return `${type} ${blob.toString('base64')}${comment ? ` ${comment}` : ''}`;
}

// ---- certificates ----------------------------------------------------------

/** Extensions Syntra can grant. Each is a flag with empty data. */
export const SSH_EXTENSIONS = [
  'permit-X11-forwarding',
  'permit-agent-forwarding',
  'permit-port-forwarding',
  'permit-pty',
  'permit-user-rc',
] as const;
export type SshExtension = (typeof SSH_EXTENSIONS)[number];

export interface CertificateInput {
  subject: SshPublicKey;
  serial: bigint;
  keyId: string;
  principals: readonly string[];
  validAfter: Date;
  validBefore: Date;
  extensions: readonly SshExtension[];
  /** The `source-address` critical option, comma-joined. Omitted when empty. */
  sourceAddresses: readonly string[];
  nonce: Buffer;
}

/** Name-data pairs, sorted by name, with each value packed as PROTOCOL.certkeys says. */
function options(pairs: readonly { name: string; data: Buffer }[]): Buffer {
  const sorted = [...pairs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Buffer.concat(sorted.map(({ name, data }) => Buffer.concat([sshString(name), sshString(data)])));
}

/** Seconds since the epoch, as a certificate carries it. */
const seconds = (date: Date): bigint => BigInt(Math.floor(date.getTime() / 1000));

/**
 * Builds and signs a user certificate with an Ed25519 CA.
 *
 * The layout is PROTOCOL.certkeys: the certificate type, a nonce, the subject
 * key's own fields, serial, type, key id, principals, validity, critical
 * options, extensions, reserved, the CA key, and the CA's signature over
 * everything before it. Returns the wire blob.
 */
export function signCertificate(input: CertificateInput, ca: { privateKey: KeyObject; publicBlob: Buffer }): Buffer {
  const certType = CERT_TYPE_FOR_KEY[input.subject.type];
  if (!certType) throw new SshKeyError('unsupported_type', `Key type ${input.subject.type} is not supported.`);
  const subject = new SshReader(input.subject.blob);
  subject.text();
  const keyFields = subject.rest();

  const critical = input.sourceAddresses.length
    ? options([{ name: 'source-address', data: sshString(input.sourceAddresses.join(',')) }])
    : Buffer.alloc(0);
  const extensions = options(input.extensions.map((name) => ({ name, data: Buffer.alloc(0) })));

  const body = Buffer.concat([
    sshString(certType),
    sshString(input.nonce),
    keyFields,
    u64(input.serial),
    u32(CERT_TYPE_USER),
    sshString(input.keyId),
    sshString(Buffer.concat(input.principals.map((p) => sshString(p)))),
    u64(seconds(input.validAfter)),
    u64(seconds(input.validBefore)),
    sshString(critical),
    sshString(extensions),
    sshString(Buffer.alloc(0)),
    sshString(ca.publicBlob),
  ]);
  const signature = sign(null, body, ca.privateKey);
  return Buffer.concat([body, sshString(Buffer.concat([sshString('ssh-ed25519'), sshString(signature)]))]);
}

export interface ParsedCertificate {
  certType: string;
  nonce: Buffer;
  /** The subject key's wire blob, rebuilt from its fields. */
  subjectBlob: Buffer;
  serial: bigint;
  type: number;
  keyId: string;
  principals: string[];
  validAfter: bigint;
  validBefore: bigint;
  criticalOptions: Record<string, string>;
  extensions: string[];
  caBlob: Buffer;
  /** Whether the Ed25519 signature verifies under `caBlob`. */
  signatureValid: boolean;
}

function readOptions(data: Buffer, withValues: boolean): { name: string; value: string }[] {
  const reader = new SshReader(data);
  const out: { name: string; value: string }[] = [];
  while (!reader.done) {
    const name = reader.text();
    const raw = reader.bytes();
    out.push({ name, value: withValues && raw.length > 0 ? new SshReader(raw).text() : '' });
  }
  return out;
}

/** Parses a certificate blob Syntra signed, and checks its signature. For tests and the console. */
export function parseCertificate(blob: Buffer): ParsedCertificate {
  const reader = new SshReader(blob);
  const certType = reader.text();
  const keyType = Object.entries(CERT_TYPE_FOR_KEY).find(([, cert]) => cert === certType)?.[0];
  if (!keyType) throw new SshKeyError('unsupported_type', `Certificate type ${certType} is not supported.`);
  const nonce = reader.bytes();
  // The subject key's fields, read per type to find where they end.
  const fieldCount: Record<string, number> = {
    'ssh-ed25519': 1,
    'ssh-rsa': 2,
    'ecdsa-sha2-nistp256': 2,
    'ecdsa-sha2-nistp384': 2,
    'ecdsa-sha2-nistp521': 2,
    'sk-ssh-ed25519@openssh.com': 2,
    'sk-ecdsa-sha2-nistp256@openssh.com': 3,
  };
  const fieldsStart = reader.position;
  for (let i = 0; i < fieldCount[keyType]!; i += 1) reader.bytes();
  const fields = blob.subarray(fieldsStart, reader.position);
  const serial = reader.u64();
  const type = reader.u32();
  const keyId = reader.text();
  const principalsReader = new SshReader(reader.bytes());
  const principals: string[] = [];
  while (!principalsReader.done) principals.push(principalsReader.text());
  const validAfter = reader.u64();
  const validBefore = reader.u64();
  const critical = readOptions(reader.bytes(), true);
  const extensions = readOptions(reader.bytes(), false).map((o) => o.name);
  reader.bytes();
  const caBlob = reader.bytes();
  const signedLength = reader.position;
  const signatureBlob = reader.bytes();
  if (!reader.done) throw new SshKeyError('malformed', 'Certificate has trailing data.');
  const signatureReader = new SshReader(signatureBlob);
  const signatureType = signatureReader.text();
  const signature = signatureReader.bytes();

  let signatureValid = false;
  const caReader = new SshReader(caBlob);
  if (signatureType === 'ssh-ed25519' && caReader.text() === 'ssh-ed25519') {
    const raw = caReader.bytes();
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
    signatureValid = verify(null, blob.subarray(0, signedLength), key, signature);
  }

  return {
    certType,
    nonce,
    subjectBlob: Buffer.concat([sshString(keyType), fields]),
    serial,
    type,
    keyId,
    principals,
    validAfter,
    validBefore,
    criticalOptions: Object.fromEntries(critical.map((o) => [o.name, o.value])),
    extensions,
    caBlob,
    signatureValid,
  };
}

// ---- key revocation lists --------------------------------------------------

const KRL_MAGIC = 0x5353484b524c0a00n;
const KRL_FORMAT_VERSION = 1;
const KRL_SECTION_CERTIFICATES = 1;
const KRL_SECTION_CERT_SERIAL_LIST = 0x20;

export interface KrlInput {
  /** `krl_version`: higher for a newer list. */
  version: bigint;
  generatedAt: Date;
  comment: string;
  /** Revoked serials, per CA public key blob. */
  revoked: readonly { caBlob: Buffer; serials: readonly bigint[] }[];
}

/**
 * A binary KRL (PROTOCOL.krl) revoking certificates by serial under each CA.
 * sshd reads it with `RevokedKeys`; `ssh-keygen -Q -f <krl> <cert>` checks it.
 */
export function encodeKrl(input: KrlInput): Buffer {
  const sections = input.revoked
    .filter((entry) => entry.serials.length > 0)
    .map((entry) => {
      const serials = [...new Set(entry.serials)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const list = Buffer.concat(serials.map((serial) => u64(serial)));
      const data = Buffer.concat([
        sshString(entry.caBlob),
        sshString(Buffer.alloc(0)),
        Buffer.from([KRL_SECTION_CERT_SERIAL_LIST]),
        sshString(list),
      ]);
      return Buffer.concat([Buffer.from([KRL_SECTION_CERTIFICATES]), sshString(data)]);
    });
  return Buffer.concat([
    u64(KRL_MAGIC),
    u32(KRL_FORMAT_VERSION),
    u64(input.version),
    u64(seconds(input.generatedAt)),
    u64(0n),
    sshString(Buffer.alloc(0)),
    sshString(input.comment),
    ...sections,
  ]);
}

/** Reads back what `encodeKrl` writes. For tests. */
export function parseKrl(blob: Buffer): { version: bigint; comment: string; revoked: { caBlob: Buffer; serials: bigint[] }[] } {
  const reader = new SshReader(blob);
  if (reader.u64() !== KRL_MAGIC) throw new SshKeyError('malformed', 'Not a KRL.');
  if (reader.u32() !== KRL_FORMAT_VERSION) throw new SshKeyError('malformed', 'Unknown KRL version.');
  const version = reader.u64();
  reader.u64();
  reader.u64();
  reader.bytes();
  const comment = reader.text();
  const revoked: { caBlob: Buffer; serials: bigint[] }[] = [];
  while (!reader.done) {
    const sectionType = reader.byte();
    const data = new SshReader(reader.bytes());
    if (sectionType !== KRL_SECTION_CERTIFICATES) continue;
    const caBlob = data.bytes();
    data.bytes();
    const serials: bigint[] = [];
    while (!data.done) {
      const certSection = data.byte();
      const list = new SshReader(data.bytes());
      if (certSection !== KRL_SECTION_CERT_SERIAL_LIST) continue;
      while (!list.done) serials.push(list.u64());
    }
    revoked.push({ caBlob, serials });
  }
  return { version, comment, revoked };
}
