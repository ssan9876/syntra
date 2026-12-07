import 'reflect-metadata';
import { beforeAll, describe, expect, it } from 'vitest';
import { createPrivateKey, randomUUID, webcrypto } from 'node:crypto';
import * as x509 from '@peculiar/x509';
import {
  SAML_STATUS_PARTIAL_LOGOUT,
  SAML_STATUS_SUCCESS,
  buildLogoutRequest,
  buildLogoutResponse,
  parseLogoutRequest,
  parseLogoutResponse,
  readSoapLogoutResponse,
  redirectBindingUrl,
  signLogoutMessage,
  soapEnvelope,
} from './logout.js';
import { decodeRedirectMessage, verifyPostSignature, verifyRedirectSignature } from './authn-request.js';
import { parseSpMetadata } from './sp-metadata.js';
import { soapLogoutSender } from './slo-soap.js';
import type { SigningMaterial } from './assertion.js';

// See saml-logout.test.ts for why the cast.
x509.cryptoProvider.set(webcrypto as unknown as never);

const IDP = 'https://sso.acme.test/saml/idp';
const SP = 'https://sp.example.test/metadata';
const SP_SLO = 'https://sp.example.test/slo';
const EMAIL = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';

const CERT_ALG = {
  name: 'RSASSA-PKCS1-v1_5',
  hash: 'SHA-256',
  publicExponent: new Uint8Array([1, 0, 1]),
  modulusLength: 2048,
} as const;

async function keyPair(cn: string): Promise<SigningMaterial> {
  const keys = (await webcrypto.subtle.generateKey(CERT_ALG, true, [
    'sign',
    'verify',
  ])) as webcrypto.CryptoKeyPair;
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomUUID().replace(/-/g, ''),
    name: `CN=${cn}`,
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    signingAlgorithm: CERT_ALG,
    keys,
    extensions: [new x509.BasicConstraintsExtension(false, undefined, true)],
  });
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
  const privateKeyPem = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();
  return { privateKeyPem, certificatePem: cert.toString('pem') };
}

let idp: SigningMaterial;
let sp: SigningMaterial;
let stranger: SigningMaterial;
beforeAll(async () => {
  [idp, sp, stranger] = await Promise.all([
    keyPair('sso.acme.test'),
    keyPair('sp.example.test'),
    keyPair('stranger.test'),
  ]);
});

const spResponse = (inResponseTo: string, status = SAML_STATUS_SUCCESS, issuer = SP) =>
  `<samlp:LogoutResponse xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${new Date().toISOString()}" InResponseTo="${inResponseTo}">` +
  `<saml:Issuer>${issuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="${status}"/></samlp:Status></samlp:LogoutResponse>`;

describe('signed logout messages', () => {
  it('signs a LogoutResponse with an enveloped signature that verifies against the IdP certificate', () => {
    const response = buildLogoutResponse({
      idpEntityId: IDP,
      destination: SP_SLO,
      inResponseTo: '_lr1',
      success: true,
      now: new Date(),
    });
    const signed = signLogoutMessage(response, idp);
    expect(signed).toContain('http://www.w3.org/2001/04/xmldsig-more#rsa-sha256');
    expect(signed).toContain('http://www.w3.org/2001/10/xml-exc-c14n#');

    const verified = verifyPostSignature(signed, [idp.certificatePem]);
    expect(verified).not.toBeNull();
    expect(parseLogoutResponse(verified!).inResponseTo).toBe('_lr1');
    // Not by another certificate.
    expect(verifyPostSignature(signed, [stranger.certificatePem])).toBeNull();
  });

  it('puts the signature after the Issuer, where the schema wants it', () => {
    const { xml } = buildLogoutRequest({
      idpEntityId: IDP,
      destination: SP_SLO,
      nameId: 'j@acme.test',
      nameIdFormat: EMAIL,
      sessionIndex: '_si1',
      now: new Date(),
    });
    const signed = signLogoutMessage(xml, idp);
    expect(signed.indexOf('</saml:Issuer>')).toBeLessThan(signed.indexOf('Signature'));
    expect(signed.indexOf('Signature')).toBeLessThan(signed.indexOf('<saml:NameID'));
    expect(parseLogoutRequest(verifyPostSignature(signed, [idp.certificatePem])!).nameId).toBe(
      'j@acme.test',
    );
  });

  it('does not verify once the signed message is altered', () => {
    const signed = signLogoutMessage(
      buildLogoutResponse({
        idpEntityId: IDP,
        destination: SP_SLO,
        inResponseTo: '_lr1',
        success: true,
        now: new Date(),
      }),
      idp,
    );
    expect(verifyPostSignature(signed.replace('_lr1', '_lr2'), [idp.certificatePem])).toBeNull();
  });

  it('signs only logout messages', () => {
    expect(() =>
      signLogoutMessage('<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_1"/>', idp),
    ).toThrow(/LogoutRequest or LogoutResponse/);
  });

  it('marks a partial logout with the second-level PartialLogout code under Success', () => {
    const parsed = parseLogoutResponse(
      buildLogoutResponse({
        idpEntityId: IDP,
        destination: SP_SLO,
        inResponseTo: '_lr1',
        success: true,
        partial: true,
        now: new Date(),
      }),
    );
    expect(parsed.status).toBe(SAML_STATUS_SUCCESS);
    expect(parsed.subStatus).toBe(SAML_STATUS_PARTIAL_LOGOUT);
  });

  it('refuses a LogoutResponse with no InResponseTo', () => {
    expect(() =>
      parseLogoutResponse(spResponse('').replace(' InResponseTo=""', '')),
    ).toThrow(/InResponseTo/);
  });
});

describe('HTTP-Redirect signature', () => {
  it('signs the exact query string the far side verifies', () => {
    const { xml } = buildLogoutRequest({
      idpEntityId: IDP,
      destination: SP_SLO,
      nameId: 'j@acme.test',
      nameIdFormat: EMAIL,
      sessionIndex: '_si1',
      now: new Date(),
    });
    const url = new URL(
      redirectBindingUrl({
        destination: `${SP_SLO}?tenant=a b`,
        field: 'SAMLRequest',
        xml,
        relayState: 'back/to?x=1',
        signing: idp,
      }),
    );
    // The SP's own query parameter is kept, ahead of the SAML ones.
    expect(url.searchParams.get('tenant')).toBe('a b');
    expect(url.searchParams.get('SigAlg')).toBe('http://www.w3.org/2001/04/xmldsig-more#rsa-sha256');
    expect(decodeRedirectMessage(url.searchParams.get('SAMLRequest')!)).toBe(xml);

    const raw = url.search.slice(1);
    const signedPart = raw.slice(raw.indexOf('SAMLRequest='), raw.indexOf('&Signature='));
    const input = {
      rawQuery: signedPart,
      signature: url.searchParams.get('Signature')!,
      sigAlg: url.searchParams.get('SigAlg')!,
    };
    expect(verifyRedirectSignature({ ...input, certificates: [idp.certificatePem] })).toBe(true);
    expect(verifyRedirectSignature({ ...input, certificates: [stranger.certificatePem] })).toBe(false);
    expect(
      verifyRedirectSignature({
        ...input,
        rawQuery: signedPart.replace('RelayState=', 'RelayState=x'),
        certificates: [idp.certificatePem],
      }),
    ).toBe(false);
  });

  it('adds no signature without a key', () => {
    const url = redirectBindingUrl({
      destination: SP_SLO,
      field: 'SAMLResponse',
      xml: spResponse('_1'),
      relayState: null,
    });
    expect(url).not.toContain('Signature=');
    expect(url).not.toContain('SigAlg=');
  });
});

describe('readSoapLogoutResponse', () => {
  it('reads an unsigned LogoutResponse from a SOAP body', () => {
    const { response, signatureChecked } = readSoapLogoutResponse(
      soapEnvelope(spResponse('_lr1')),
      [sp.certificatePem],
    );
    expect(signatureChecked).toBe(false);
    expect(response).toMatchObject({ inResponseTo: '_lr1', issuer: SP, status: SAML_STATUS_SUCCESS });
  });

  it('checks a signature when one is present and reads the verified bytes', () => {
    const signed = signLogoutMessage(spResponse('_lr1'), sp);
    const { response, signatureChecked } = readSoapLogoutResponse(soapEnvelope(signed), [
      sp.certificatePem,
    ]);
    expect(signatureChecked).toBe(true);
    expect(response.inResponseTo).toBe('_lr1');
  });

  it('refuses a signature by a certificate the SP did not register', () => {
    const signed = signLogoutMessage(spResponse('_lr1'), stranger);
    expect(() => readSoapLogoutResponse(soapEnvelope(signed), [sp.certificatePem])).toThrow(
      /does not verify/,
    );
  });

  it('refuses a signed response whose status was changed after signing', () => {
    const signed = signLogoutMessage(
      spResponse('_lr1', 'urn:oasis:names:tc:SAML:2.0:status:Responder'),
      sp,
    );
    const altered = signed.replace('status:Responder', 'status:Success');
    expect(() => readSoapLogoutResponse(soapEnvelope(altered), [sp.certificatePem])).toThrow(
      /does not verify/,
    );
  });

  it('refuses a Body with a second element, the shape a wrapping attack needs', () => {
    const genuine = signLogoutMessage(
      spResponse('_lr1', 'urn:oasis:names:tc:SAML:2.0:status:Responder'),
      sp,
    );
    const forged = spResponse('_lr1');
    for (const body of [forged + genuine, genuine + forged]) {
      expect(() =>
        readSoapLogoutResponse(
          `<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body>${body}</soap-env:Body></soap-env:Envelope>`,
          [sp.certificatePem],
        ),
      ).toThrow(/exactly one element/);
    }
  });

  it('refuses a SOAP Fault, a non-SOAP answer and another SAML message', () => {
    expect(() =>
      readSoapLogoutResponse(
        soapEnvelope('<soap-env:Fault xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><faultstring>no</faultstring></soap-env:Fault>'),
        [],
      ),
    ).toThrow(/Fault/);
    expect(() => readSoapLogoutResponse(spResponse('_lr1'), [])).toThrow(/SOAP 1.1 envelope/);
    const { xml } = buildLogoutRequest({
      idpEntityId: IDP,
      destination: SP_SLO,
      nameId: 'j@acme.test',
      nameIdFormat: EMAIL,
      sessionIndex: '_si1',
      now: new Date(),
    });
    expect(() => readSoapLogoutResponse(soapEnvelope(xml), [])).toThrow(/expected a LogoutResponse/);
  });
});

describe('SP metadata', () => {
  it('reads the SOAP single logout endpoint beside the browser one', () => {
    const parsed = parseSpMetadata(
      `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${SP}">` +
        `<md:SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
        `<md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:SOAP" Location="https://sp.example.test/slo/soap"/>` +
        `<md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://sp.example.test/slo/redirect"/>` +
        `<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.test/acs" index="0"/>` +
        `</md:SPSSODescriptor></md:EntityDescriptor>`,
    );
    expect(parsed.sloSoapUrl).toBe('https://sp.example.test/slo/soap');
    expect(parsed.sloUrl).toBe('https://sp.example.test/slo/redirect');
    expect(parsed.sloBinding).toBe('HTTP-Redirect');
  });

  it('has no SOAP endpoint when the metadata lists none', () => {
    const parsed = parseSpMetadata(
      `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${SP}">` +
        `<md:SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
        `<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.test/acs" index="0"/>` +
        `</md:SPSSODescriptor></md:EntityDescriptor>`,
    );
    expect(parsed.sloSoapUrl).toBeNull();
  });
});

describe('soapLogoutSender', () => {
  const input = () => ({
    idpEntityId: IDP,
    destination: 'https://sp.example.test/slo/soap',
    spEntityId: SP,
    spCertificates: [sp.certificatePem],
    nameId: 'j@acme.test',
    nameIdFormat: EMAIL,
    sessionIndex: '_si1',
    key: idp,
    now: new Date(),
  });

  /** A fake SP: reads the request, checks its signature, answers with `answer`. */
  const fakeSp = (answer: (requestId: string) => { status: number; body: string }) => {
    const seen: { url: string; headers: Record<string, string>; requestId: string }[] = [];
    const fetch = async (url: string | URL, init?: RequestInit) => {
      const body = String(init?.body);
      const inner = body.slice(body.indexOf('<samlp:LogoutRequest'), body.indexOf('</soap-env:Body>'));
      const verified = verifyPostSignature(inner, [idp.certificatePem]);
      if (verified === null) throw new Error('fake SP: request signature does not verify');
      const requestId = parseLogoutRequest(verified).id;
      seen.push({ url: String(url), headers: init?.headers as Record<string, string>, requestId });
      const { status, body: text } = answer(requestId);
      return new Response(text, { status });
    };
    return { fetch, seen };
  };

  it('posts a signed LogoutRequest and accepts the matching LogoutResponse', async () => {
    const { fetch, seen } = fakeSp((id) => ({
      status: 200,
      body: soapEnvelope(signLogoutMessage(spResponse(id), sp)),
    }));
    const result = await soapLogoutSender({ allowPrivateAddresses: false, fetch })(input());
    expect(result).toMatchObject({ delivered: true, status: 200 });
    expect(result.requestId).toBe(seen[0]!.requestId);
    expect(seen[0]!.url).toBe('https://sp.example.test/slo/soap');
    expect(seen[0]!.headers['content-type']).toMatch(/^text\/xml/);
  });

  it('refuses, for good, an answer to another request, from another SP, or not Success', async () => {
    const cases: ((id: string) => string)[] = [
      () => spResponse('_someone-else'),
      (id) => spResponse(id, SAML_STATUS_SUCCESS, 'https://other.example.test'),
      (id) => spResponse(id, 'urn:oasis:names:tc:SAML:2.0:status:Responder'),
      () => '<html>ok</html>',
    ];
    for (const make of cases) {
      const { fetch } = fakeSp((id) => ({ status: 200, body: soapEnvelope(make(id)) }));
      const result = await soapLogoutSender({ allowPrivateAddresses: false, fetch })(input());
      expect(result).toMatchObject({ delivered: false, permanent: true });
    }
  });

  it('retries a 503 and a transport error, and gives up on a 404', async () => {
    const retry = await soapLogoutSender({
      allowPrivateAddresses: false,
      fetch: fakeSp(() => ({ status: 503, body: '' })).fetch,
    })(input());
    expect(retry).toMatchObject({ delivered: false, permanent: false, status: 503 });

    const gone = await soapLogoutSender({
      allowPrivateAddresses: false,
      fetch: fakeSp(() => ({ status: 404, body: '' })).fetch,
    })(input());
    expect(gone).toMatchObject({ delivered: false, permanent: true, status: 404 });

    const down = await soapLogoutSender({
      allowPrivateAddresses: false,
      fetch: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    })(input());
    expect(down).toMatchObject({ delivered: false, permanent: false, status: null });
    if (!down.delivered) expect(down.error).toContain('ECONNREFUSED');
  });

  it('refuses a private address through guardedFetch', async () => {
    const result = await soapLogoutSender({ allowPrivateAddresses: false })({
      ...input(),
      destination: 'https://127.0.0.1/slo/soap',
    });
    expect(result).toMatchObject({ delivered: false });
  });
});
