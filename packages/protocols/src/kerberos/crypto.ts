/**
 * The two Kerberos encryption types Syntra accepts: aes128-cts-hmac-sha1-96
 * (17) and aes256-cts-hmac-sha1-96 (18), per RFC 3961 (the simplified profile)
 * and RFC 3962.
 *
 * Nothing else is implemented, on purpose. RC4-HMAC (23) and the DES family
 * are refused by the acceptor before any key is touched; see `acceptor.ts`.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  pbkdf2Sync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const ETYPE_AES128_CTS_HMAC_SHA1_96 = 17;
export const ETYPE_AES256_CTS_HMAC_SHA1_96 = 18;

export type AesEtype = typeof ETYPE_AES128_CTS_HMAC_SHA1_96 | typeof ETYPE_AES256_CTS_HMAC_SHA1_96;

/** Names for the encryption types an administrator might meet, for messages. */
export const ETYPE_NAMES: Record<number, string> = {
  1: 'des-cbc-crc',
  3: 'des-cbc-md5',
  16: 'des3-cbc-sha1',
  17: 'aes128-cts-hmac-sha1-96',
  18: 'aes256-cts-hmac-sha1-96',
  19: 'aes128-cts-hmac-sha256-128',
  20: 'aes256-cts-hmac-sha384-192',
  23: 'rc4-hmac',
  24: 'rc4-hmac-exp',
};

export function etypeName(etype: number): string {
  return ETYPE_NAMES[etype] ?? `enctype ${etype}`;
}

export function isAesEtype(etype: number): etype is AesEtype {
  return etype === ETYPE_AES128_CTS_HMAC_SHA1_96 || etype === ETYPE_AES256_CTS_HMAC_SHA1_96;
}

/** Key length in bytes for an AES enctype. */
export function keyLength(etype: AesEtype): 16 | 32 {
  return etype === ETYPE_AES128_CTS_HMAC_SHA1_96 ? 16 : 32;
}

export class KerberosCryptoError extends Error {
  override readonly name = 'KerberosCryptoError';
}

const BLOCK = 16;
const CONFOUNDER = 16;
const MAC = 12;

function cipherName(key: Buffer, mode: 'cbc' | 'ecb'): string {
  if (key.length === 16) return `aes-128-${mode}`;
  if (key.length === 32) return `aes-256-${mode}`;
  throw new KerberosCryptoError(`AES key of ${key.length} bytes`);
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * n-fold, RFC 3961 section 5.1: the input repeated with a 13-bit rotation per
 * copy up to the least common multiple of the two lengths, then summed in
 * `outBytes`-sized chunks with one's-complement addition.
 *
 * A transcription of MIT krb5's `krb5int_nfold`, checked against the RFC's
 * published vectors in `crypto.test.ts`.
 */
export function nfold(input: Buffer, outBytes: number): Buffer {
  const inBytes = input.length;
  if (inBytes === 0 || outBytes <= 0) throw new KerberosCryptoError('n-fold of nothing');
  const inBits = inBytes << 3;
  const lcm = (inBytes * outBytes) / gcd(inBytes, outBytes);
  const out = new Uint8Array(outBytes);
  let carry = 0;
  for (let i = lcm - 1; i >= 0; i -= 1) {
    const msbit =
      (inBits - 1 + (inBits + 13) * Math.floor(i / inBytes) + ((inBytes - (i % inBytes)) << 3)) %
      inBits;
    const hi = input[(inBytes - 1 - (msbit >>> 3)) % inBytes]!;
    const lo = input[(inBytes - (msbit >>> 3)) % inBytes]!;
    carry += (((hi << 8) | lo) >>> ((msbit & 7) + 1)) & 0xff;
    carry += out[i % outBytes]!;
    out[i % outBytes] = carry & 0xff;
    carry >>>= 8;
  }
  if (carry) {
    for (let i = outBytes - 1; i >= 0; i -= 1) {
      carry += out[i]!;
      out[i] = carry & 0xff;
      carry >>>= 8;
    }
  }
  return Buffer.from(out);
}

function aesCbcRaw(key: Buffer, iv: Buffer, data: Buffer, decrypt: boolean): Buffer {
  const make = decrypt ? createDecipheriv : createCipheriv;
  const cipher = make(cipherName(key, 'cbc'), key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

/**
 * AES in CBC mode with ciphertext stealing, as RFC 3962 section 5 defines it:
 * the last two blocks are always swapped, even when the input is a whole
 * number of blocks. Zero IV, which is what Kerberos uses.
 */
export function aesCtsEncrypt(key: Buffer, plaintext: Buffer, iv = Buffer.alloc(BLOCK)): Buffer {
  const n = plaintext.length;
  if (n < BLOCK) throw new KerberosCryptoError('CTS input shorter than one block');
  if (n === BLOCK) return aesCbcRaw(key, iv, plaintext, false);
  const blocks = Math.ceil(n / BLOCK);
  const padded = Buffer.alloc(blocks * BLOCK);
  plaintext.copy(padded);
  const c = aesCbcRaw(key, iv, padded, false);
  const lastLen = n - (blocks - 1) * BLOCK;
  return Buffer.concat([
    c.subarray(0, (blocks - 2) * BLOCK),
    c.subarray((blocks - 1) * BLOCK, blocks * BLOCK),
    c.subarray((blocks - 2) * BLOCK, (blocks - 2) * BLOCK + lastLen),
  ]);
}

export function aesCtsDecrypt(key: Buffer, ciphertext: Buffer, iv = Buffer.alloc(BLOCK)): Buffer {
  const n = ciphertext.length;
  if (n < BLOCK) throw new KerberosCryptoError('CTS input shorter than one block');
  if (n === BLOCK) return aesCbcRaw(key, iv, ciphertext, true);
  const blocks = Math.ceil(n / BLOCK);
  const lastLen = n - (blocks - 1) * BLOCK;
  const head = ciphertext.subarray(0, (blocks - 2) * BLOCK);
  // The block that sits second-to-last on the wire is the CBC chain's last.
  const swapped = ciphertext.subarray((blocks - 2) * BLOCK, (blocks - 1) * BLOCK);
  const tail = ciphertext.subarray((blocks - 1) * BLOCK);
  // Decrypting it under ECB leaves (P_last || 0) XOR C_{n-1}; the zero padding
  // means its trailing bytes ARE the stolen bytes of C_{n-1}.
  const ecb = createDecipheriv(cipherName(key, 'ecb'), key, null);
  ecb.setAutoPadding(false);
  const d = Buffer.concat([ecb.update(swapped), ecb.final()]);
  const prev = Buffer.concat([tail, d.subarray(lastLen)]);
  const rebuilt = Buffer.concat([head, prev, swapped]);
  return aesCbcRaw(key, iv, rebuilt, true).subarray(0, n);
}

/**
 * DK(key, constant), RFC 3961 section 5.1, for the AES enctypes: DR iterated
 * with the cipher's one-block encryption, and random-to-key the identity.
 */
export function deriveKey(baseKey: Buffer, constant: Buffer): Buffer {
  const length = baseKey.length;
  if (length !== 16 && length !== 32) throw new KerberosCryptoError(`AES key of ${length} bytes`);
  const ecb = (block: Buffer) => {
    const c = createCipheriv(cipherName(baseKey, 'ecb'), baseKey, null);
    c.setAutoPadding(false);
    return Buffer.concat([c.update(block), c.final()]);
  };
  const parts: Buffer[] = [];
  let block = nfold(constant, BLOCK);
  let have = 0;
  while (have < length) {
    block = ecb(block);
    parts.push(block);
    have += BLOCK;
  }
  return Buffer.concat(parts).subarray(0, length);
}

function usageConstant(usage: number, suffix: number): Buffer {
  const b = Buffer.alloc(5);
  b.writeUInt32BE(usage >>> 0, 0);
  b[4] = suffix;
  return b;
}

/**
 * RFC 3961 section 5.3 encryption: a random confounder, the plaintext, CTS
 * under Ke, and a 96-bit HMAC-SHA1 under Ki over confounder and plaintext.
 */
export function encrypt(
  baseKey: Buffer,
  usage: number,
  plaintext: Buffer,
  confounder: Buffer = randomBytes(CONFOUNDER),
): Buffer {
  if (confounder.length !== CONFOUNDER) throw new KerberosCryptoError('bad confounder');
  const ke = deriveKey(baseKey, usageConstant(usage, 0xaa));
  const ki = deriveKey(baseKey, usageConstant(usage, 0x55));
  const data = Buffer.concat([confounder, plaintext]);
  const mac = createHmac('sha1', ki).update(data).digest().subarray(0, MAC);
  return Buffer.concat([aesCtsEncrypt(ke, data), mac]);
}

/**
 * The inverse of `encrypt`. Throws on a short input or a MAC that does not
 * verify; the MAC is compared in constant time and checked before the
 * plaintext is returned to anybody.
 */
export function decrypt(baseKey: Buffer, usage: number, ciphertext: Buffer): Buffer {
  if (ciphertext.length < CONFOUNDER + MAC) throw new KerberosCryptoError('ciphertext too short');
  const ke = deriveKey(baseKey, usageConstant(usage, 0xaa));
  const ki = deriveKey(baseKey, usageConstant(usage, 0x55));
  const body = ciphertext.subarray(0, ciphertext.length - MAC);
  const mac = ciphertext.subarray(ciphertext.length - MAC);
  const data = aesCtsDecrypt(ke, body);
  const expected = createHmac('sha1', ki).update(data).digest().subarray(0, MAC);
  if (!timingSafeEqual(expected, mac)) throw new KerberosCryptoError('integrity check failed');
  return data.subarray(CONFOUNDER);
}

/**
 * PBKDF2-HMAC-SHA1 string-to-key, RFC 3962 section 4, with the default 4096
 * iterations. Syntra never derives a service key from a password at runtime
 * (the keytab carries the keys); this exists for tests and for the published
 * vectors that pin the rest of this file down.
 */
export function stringToKey(
  etype: AesEtype,
  password: string,
  salt: string | Buffer,
  iterations = 4096,
): Buffer {
  const length = keyLength(etype);
  const tkey = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, length, 'sha1');
  return deriveKey(tkey, Buffer.from('kerberos', 'ascii'));
}
