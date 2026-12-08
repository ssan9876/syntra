import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KeytabError, MAX_KEYTAB_BYTES, parseKeytab, readKeytab, writeKeytab } from './keytab.js';

const REALM = 'CORP.EXAMPLE.COM';
const SPN = 'HTTP/sso.corp.example.com';

describe('parseKeytab', () => {
  const aes256 = randomBytes(32);
  const aes128 = randomBytes(16);
  const file = writeKeytab([
    { principal: SPN, realm: REALM, kvno: 3, etype: 18, key: aes256 },
    { principal: SPN, realm: REALM, kvno: 3, etype: 17, key: aes128 },
    { principal: SPN, realm: REALM, kvno: 3, etype: 23, key: randomBytes(16) },
    { principal: SPN, realm: REALM, kvno: 3, etype: 3, key: randomBytes(8) },
  ]);

  it('keeps the AES keys and lists what it left out', () => {
    const parsed = parseKeytab(file);
    expect(parsed.keys).toEqual([
      { principal: SPN, realm: REALM, kvno: 3, etype: 18, key: aes256 },
      { principal: SPN, realm: REALM, kvno: 3, etype: 17, key: aes128 },
    ]);
    expect(parsed.skipped).toEqual([
      { principal: SPN, realm: REALM, kvno: 3, etype: 'rc4-hmac' },
      { principal: SPN, realm: REALM, kvno: 3, etype: 'des-cbc-md5' },
    ]);
  });

  it('reads a 32-bit key version past 255', () => {
    const big = writeKeytab([{ principal: SPN, realm: REALM, kvno: 300, etype: 18, key: aes256 }]);
    expect(parseKeytab(big).keys[0]!.kvno).toBe(300);
  });

  it('drops an AES entry whose key has the wrong length', () => {
    const odd = writeKeytab([{ principal: SPN, realm: REALM, kvno: 1, etype: 18, key: randomBytes(16) }]);
    expect(parseKeytab(odd)).toMatchObject({ keys: [], skipped: [{ etype: 'aes256-cts-hmac-sha1-96' }] });
  });

  it('skips holes', () => {
    const hole = Buffer.alloc(4 + 6);
    hole.writeInt32BE(-6, 0);
    const withHole = Buffer.concat([file.subarray(0, 2), hole, file.subarray(2)]);
    expect(readKeytab(withHole)).toHaveLength(4);
  });

  it('refuses what is not a version 2 keytab', () => {
    expect(() => readKeytab(Buffer.from([0x05, 0x01, 0, 0, 0, 0]))).toThrow(/version 1/);
    expect(() => readKeytab(Buffer.from('hello'))).toThrow(KeytabError);
    expect(() => readKeytab(Buffer.alloc(1))).toThrow(KeytabError);
  });

  it('refuses truncated entries and oversized files', () => {
    for (const cut of [8, 20, file.length - 40]) {
      expect(() => readKeytab(file.subarray(0, cut))).toThrow(KeytabError);
    }
    expect(() => readKeytab(Buffer.concat([file, Buffer.alloc(MAX_KEYTAB_BYTES)]))).toThrow(/64 KiB/);
    const lying = Buffer.from(file);
    lying.writeInt32BE(0x7fffffff, 2);
    expect(() => readKeytab(lying)).toThrow(/truncated/);
  });
});
