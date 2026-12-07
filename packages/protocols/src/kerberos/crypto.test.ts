import { describe, expect, it } from 'vitest';
import {
  aesCtsDecrypt,
  aesCtsEncrypt,
  decrypt,
  deriveKey,
  encrypt,
  nfold,
  stringToKey,
} from './crypto.js';

const hex = (value: string) => Buffer.from(value.replace(/\s+/g, ''), 'hex');

describe('n-fold (RFC 3961 appendix A.1)', () => {
  const cases: Array<[string, number, string]> = [
    ['012345', 64, 'be072631276b1955'],
    ['password', 56, '78a07b6caf85fa'],
    ['Rough Consensus, and Running Code', 64, 'bb6ed30870b7f0e0'],
    ['password', 168, '59e4a8ca7c0385c3c37b3f6d2000247cb6e6bd5b3e'],
    [
      'MASSACHVSETTS INSTITVTE OF TECHNOLOGY',
      192,
      'db3b0d8f0b061e603282b308a50841229ad798fab9540c1b',
    ],
    ['Q', 168, '518a54a215a8452a518a54a215a8452a518a54a215'],
    ['ba', 168, 'fb25d531ae8974499f52fd92ea9857c4ba24cf297e'],
    ['kerberos', 64, '6b65726265726f73'],
    ['kerberos', 128, '6b65726265726f737b9b5b2b93132b93'],
    ['kerberos', 168, '8372c236344e5f1550cd0747e15d62ca7a5a3bcea4'],
    ['kerberos', 256, '6b65726265726f737b9b5b2b93132b935c9bdcdad95c9899c4cae4dee6d6cae4'],
  ];
  it.each(cases)('%s folded to %d bits', (input, bits, expected) => {
    expect(nfold(Buffer.from(input, 'ascii'), bits / 8).toString('hex')).toBe(expected);
  });
});

describe('string-to-key (RFC 3962 appendix B)', () => {
  const salt = 'ATHENA.MIT.EDUraeburn';
  it.each([
    [1, '42263c6e89f4fc28b8df68ee09799f15', 'fe697b52bc0d3ce14432ba036a92e65bbb52280990a2fa27883998d72af30161'],
    [2, 'c651bf29e2300ac27fa469d693bdda13', 'a2e16d16b36069c135d5e9d2e25f896102685618b95914b467c67622225824ff'],
    [1200, '4c01cd46d632d01e6dbe230a01ed642a', '55a6ac740ad17b4846941051e1e8b0a7548d93b0ab30a8bc3ff16280382b8c2a'],
  ])('password, %d iterations', (iterations, aes128, aes256) => {
    expect(stringToKey(17, 'password', salt, iterations).toString('hex')).toBe(aes128);
    expect(stringToKey(18, 'password', salt, iterations).toString('hex')).toBe(aes256);
  });

  it('a non-ASCII pass phrase (g-clef) is UTF-8', () => {
    expect(stringToKey(17, '\u{1d11e}', 'EXAMPLE.COMpianist', 50).toString('hex')).toBe(
      'f149c1f2e154a73452d43e7fe62a56e5',
    );
  });
});

describe('AES-CTS (RFC 3962 appendix B)', () => {
  const key = hex('636869636b656e207465726979616b69');
  const text = Buffer.from(
    'I would like the General Gau\'s Chicken, please, and wonton soup.',
    'ascii',
  );
  const cases: Array<[number, string]> = [
    [17, 'c6353568f2bf8cb4d8a580362da7ff7f97'],
    [31, 'fc00783e0efdb2c1d445d4c8eff7ed2297687268d6ecccc0c07b25e25ecfe5'],
    [32, '39312523a78662d5be7fcbcc98ebf5a897687268d6ecccc0c07b25e25ecfe584'],
    [47, '97687268d6ecccc0c07b25e25ecfe584b3fffd940c16a18c1b5549d2f838029e39312523a78662d5be7fcbcc98ebf5'],
    [48, '97687268d6ecccc0c07b25e25ecfe5849dad8bbb96c4cdc03bc103e1a194bbd839312523a78662d5be7fcbcc98ebf5a8'],
    [
      64,
      '97687268d6ecccc0c07b25e25ecfe58439312523a78662d5be7fcbcc98ebf5a84807efe836ee89a526730dbc2f7bc8409dad8bbb96c4cdc03bc103e1a194bbd8',
    ],
  ];
  it.each(cases)('%d bytes', (length, expected) => {
    const input = text.subarray(0, length);
    const output = aesCtsEncrypt(key, input);
    expect(output.toString('hex')).toBe(expected);
    expect(aesCtsDecrypt(key, output).equals(input)).toBe(true);
  });
});

describe('key derivation (MIT krb5 t_derive.c)', () => {
  const aes128 = hex('42263C6E89F4FC28B8DF68EE09799F15');
  const aes256 = hex('FE697B52BC0D3CE14432BA036A92E65BBB52280990A2FA27883998D72AF30161');
  it.each([
    [aes128, '0000000299', '34280A382BC92769B2DA2F9EF066854B'],
    [aes128, '00000002AA', '5B14FC4E250E14DDF9DCCF1AF6674F53'],
    [aes128, '0000000255', '4ED31063621684F09AE8D89991AF3E8F'],
    [aes256, '0000000299', 'BFAB388BDCB238E9F9C98D6A878304F04D30C82556375AC507A7A852790F4674'],
    [aes256, '00000002AA', 'C7CFD9CD75FE793A586A542D87E0D1396F1134A104BB1A9190B8C90ADA3DDF37'],
    [aes256, '0000000255', '97151B4C76945063E2EB0529DC067D97D7BBA90776D8126D91F34F3101AEA8BA'],
  ])('derives %#', (base, constant, expected) => {
    expect(deriveKey(base, hex(constant)).toString('hex')).toBe(expected.toLowerCase());
  });
});

describe('decryption known answers (MIT krb5 t_decrypt.c)', () => {
  const cases: Array<[string, string, number, string, string]> = [
    ['aes128 empty', '', 0, '5A5C0F0BA54F3828B2195E66CA24A289', '49FF8E11C173D9583A3254FBE7B1F1DF36C538E8416784A1672E6676'],
    ['aes128 1 byte', '1', 1, '98450E3F3BAA13F5C99BEB936981B06F', 'F86742F537B35DC2174A4DBAA920FAF9042090B065E1EBB1CAD9A65394'],
    ['aes128 9 bytes', '9 bytesss', 2, '9062430C8CDA3388922E6D6A509F5B7A', '68FB9679601F45C78857B2BF820FD6E53ECA8D42FD4B1D7024A09205ABB7CD2EC26C355D2F'],
    ['aes128 13 bytes', '13 bytes byte', 3, '033EE6502C54FD23E27791E987983827', 'EC366D0327A933BF49330E650E49BC6B974637FE80BF532FE51795B4809718E6194724DB948D1FD637'],
    ['aes128 30 bytes', '30 bytes bytes bytes bytes byt', 4, 'DCEEB70B3DE76562E689226C76429148', 'C96081032D5D8EEB7E32B4089F789D0FAA481DEA74C0F97CBF3146DDFCF8E800156ECB532FC203E30FF600B63B350939FECE510F02D7FF1E7BAC'],
    ['aes256 empty', '', 0, '17F275F2954F2ED1F90C377BA7F4D6A369AA0136E0BF0C927AD6133C693759A9', 'E5094C55EE7B38262E2B044280B069379A95BF95BD8376FB3281B435'],
    ['aes256 1 byte', '1', 1, 'B9477E1FF0329C0050E20CE6C72D2DFF27E8FE541AB0954429A9CB5B4F7B1E2A', '406150B97AEB76D43B36B62CC1ECDFBE6F40E95755E0BEB5C27825F3A4'],
    ['aes256 9 bytes', '9 bytesss', 2, 'B1AE4CD8462AFF1677053CC9279AAC30B796FB81CE21474DD3DDBCFEA4EC76D7', '09957AA25FCAF88F7B39E4406E633012D5FEA21853F6478DA7065CAEF41FD454A40824EEC5'],
    ['aes256 13 bytes', '13 bytes byte', 3, 'E5A72BE9B7926C1225BAFEF9C1872E7BA4CDB2B17893D84ABD90ACDD8764D966', 'D8F1AAFEEC84587CC3E700A774E56651A6D693E174EC4473B5E6D96F80297A653FB818AD893E719F96'],
    ['aes256 30 bytes', '30 bytes bytes bytes bytes byt', 4, 'F1C795E9248A09338D82C3F8D5B567040B0110736845041347235B1404231398', 'D1137A4D634CFECE924DBC3BF6790648BD5CFF7DE0E7B99460211D0DAEF3D79A295C688858F3B34B9CBD6EEBAE81DAF6B734D4D498B6714F1C1D'],
  ];
  it.each(cases)('%s', (_name, plaintext, usage, key, ciphertext) => {
    expect(decrypt(hex(key), usage, hex(ciphertext)).toString('ascii')).toBe(plaintext);
  });

  it('refuses a ciphertext whose MAC does not verify', () => {
    const [, , usage, key, ciphertext] = cases[2]!;
    const tampered = hex(ciphertext);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => decrypt(hex(key), usage, tampered)).toThrow(/integrity/);
    const body = hex(ciphertext);
    body[3]! ^= 1;
    expect(() => decrypt(hex(key), usage, body)).toThrow(/integrity/);
  });

  it('refuses the right ciphertext under the wrong key usage', () => {
    const [, , usage, key, ciphertext] = cases[2]!;
    expect(() => decrypt(hex(key), usage + 1, hex(ciphertext))).toThrow(/integrity/);
  });

  it('refuses a ciphertext too short to hold a confounder and a MAC', () => {
    expect(() => decrypt(hex(cases[0]![3]), 0, Buffer.alloc(27))).toThrow(/too short/);
  });

  it('round-trips its own encryption', () => {
    const key = hex(cases[7]![3]);
    for (const length of [0, 1, 15, 16, 17, 31, 32, 33, 100]) {
      const plain = Buffer.alloc(length, 0x41);
      expect(decrypt(key, 11, encrypt(key, 11, plain)).equals(plain)).toBe(true);
    }
  });
});
