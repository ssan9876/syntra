import 'reflect-metadata';
import { beforeEach, describe, expect, it } from 'vitest';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { prisma, withTenant } from '@syntra/db';
import {
  assignApplication,
  createApplication,
  createUser,
  hashPassword,
  saveSamlConfig,
  setPasswordHash,
  upsertSamlConfig,
} from '@syntra/core';
import { generateKeyPairSync } from 'node:crypto';
import { redirectBindingUrl, verifyPostSignature, verifyRedirectSignature } from '@syntra/protocols';
import { buildTestApp, TEST_HOST } from '../test-support.js';
import {
  SP, authnRequest, samlConfig, samlKeyOptions, spPrivatePem, spPublicPem,
} from './saml-sso-post.test.js';

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const WIKI = 'https://wiki.example.test/metadata';
const WIKI_SLO = 'https://wiki.example.test/slo';
const EMAIL = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let crmId: string;
let wikiId: string;
let session: string;

/** The browser's cookies: `inject` keeps no jar, so the test is the jar. */
let jar: Record<string, string>;

const cookieHeader = () =>
  Object.entries(jar)
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');

async function browse(method: 'GET' | 'POST', url: string, payload?: unknown) {
  const res = await ctx.app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(Object.keys(jar).length ? { cookie: cookieHeader() } : {}) },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  for (const c of res.cookies) jar[c.name] = c.value;
  return res;
}

const deflated = (xml: string) => encodeURIComponent(deflateRawSync(Buffer.from(xml)).toString('base64'));
const inflate = (value: string) => inflateRawSync(Buffer.from(value, 'base64')).toString('utf8');

const logoutRequestFromCrm = (sessionIndex: string) =>
  `<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_crm_lr" Version="2.0" IssueInstant="${new Date().toISOString()}"><saml:Issuer>${SP}</saml:Issuer><saml:NameID>j@acme.test</saml:NameID><samlp:SessionIndex>${sessionIndex}</samlp:SessionIndex></samlp:LogoutRequest>`;

const wikiAnswer = (inResponseTo: string, over: { issuer?: string; status?: string } = {}) =>
  `<samlp:LogoutResponse xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_wiki_r" Version="2.0" IssueInstant="${new Date().toISOString()}" InResponseTo="${inResponseTo}"><saml:Issuer>${over.issuer ?? WIKI}</saml:Issuer><samlp:Status><samlp:StatusCode Value="${over.status ?? 'urn:oasis:names:tc:SAML:2.0:status:Success'}"/></samlp:Status></samlp:LogoutResponse>`;

/** The tenant's SAML certificate, as its metadata publishes it. */
async function idpCertificate(): Promise<string> {
  const res = await ctx.app.inject({ method: 'GET', url: '/saml/metadata', headers: { host: TEST_HOST } });
  const base64 = res.body.match(/<(?:ds:)?X509Certificate>([^<]+)</)![1]!.replace(/\s+/g, '');
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/** Follows one hop of the chain to the wiki and returns the LogoutRequest it carries. */
async function hopToWiki(chainPath: string) {
  const res = await browse('GET', chainPath);
  expect(res.statusCode).toBe(302);
  const location = new URL(res.headers.location as string);
  expect(location.origin + location.pathname).toBe(WIKI_SLO);
  const xml = inflate(location.searchParams.get('SAMLRequest')!);
  const raw = location.search.slice(1);
  const signed = verifyRedirectSignature({
    rawQuery: raw.slice(raw.indexOf('SAMLRequest='), raw.indexOf('&Signature=')),
    signature: location.searchParams.get('Signature')!,
    sigAlg: location.searchParams.get('SigAlg')!,
    certificates: [await idpCertificate()],
  });
  return { xml, signed, id: xml.match(/ ID="([^"]+)"/)![1]! };
}

describe('SAML single logout propagation', () => {
  beforeEach(async () => {
    ctx = await buildTestApp();
    await ctx.app.ready();
    await prisma.tenant.update({ where: { id: ctx.tenantId }, data: { primaryDomain: TEST_HOST } });
    jar = {};

    const ids = await withTenant(ctx.tenantId, async (tx) => {
      const user = await createUser(tx, { login: 'jdoe', email: 'j@acme.test', displayName: 'J Doe' });
      await setPasswordHash(tx, user.id, PASSWORD_HASH);
      const crm = await createApplication(tx, { name: 'CRM', slug: 'crm', type: 'saml' });
      const wiki = await createApplication(tx, { name: 'Wiki <b>', slug: 'wiki', type: 'saml' });
      await assignApplication(tx, crm.id, { type: 'user', id: user.id });
      return { crm: crm.id, wiki: wiki.id };
    });
    crmId = ids.crm;
    wikiId = ids.wiki;
    await saveSamlConfig(
      ctx.tenantId,
      crmId,
      samlConfig({ sloUrl: 'https://sp.example.test/slo', sloBinding: 'HTTP-POST' }),
      samlKeyOptions,
    );
    await withTenant(ctx.tenantId, (tx) =>
      upsertSamlConfig(tx, wikiId, {
        spEntityId: WIKI, acsUrls: ['https://wiki.example.test/acs'], defaultAcsUrl: null,
        acsBinding: 'HTTP-POST', nameIdFormat: EMAIL, nameIdClaim: null, spCertificates: [],
        wantAuthnRequestsSigned: false, encryptAssertions: false, encryptionCertificate: null,
        sloUrl: WIKI_SLO, sloBinding: 'HTTP-Redirect', allowIdpInitiated: false,
        assertionLifetimeMs: 300_000,
      }),
    );

    const login = await browse('POST', '/api/auth/login', { login: 'jdoe', password: PASSWORD });
    expect(login.statusCode).toBe(200);

    // Signed in to the CRM through SAML, and to the wiki as well.
    expect((await browse('GET', `/saml/sso?SAMLRequest=${deflated(authnRequest())}`)).statusCode).toBe(200);
    session = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.samlSsoSession.findFirstOrThrow({ where: { applicationId: crmId } });
      await tx.samlSsoSession.create({
        data: {
          tenantId: ctx.tenantId, sessionId: row.sessionId, applicationId: wikiId,
          nameId: 'j@acme.test', sessionIndex: '_wiki_si',
        },
      });
      return row.sessionIndex;
    });
  });

  it('carries a signed LogoutRequest to the wiki, then answers the CRM with a signed LogoutResponse', async () => {
    const start = await browse('GET', `/saml/slo?SAMLRequest=${deflated(logoutRequestFromCrm(session))}`);
    expect(start.statusCode).toBe(302);
    const chainPath = start.headers.location as string;
    expect(chainPath).toMatch(/^\/saml\/logout\/[0-9a-f-]{36}$/);
    expect(jar.syntra_session).toBe('');
    expect(jar.syntra_saml_bind).toBeTruthy();

    const hop = await hopToWiki(chainPath);
    expect(hop.signed).toBe(true);
    expect(hop.xml).toContain('<samlp:SessionIndex>_wiki_si</samlp:SessionIndex>');
    expect(hop.xml).toContain(`<saml:Issuer>http://${TEST_HOST}/saml/idp</saml:Issuer>`);

    const back = await browse('GET', `/saml/slo?SAMLResponse=${deflated(wikiAnswer(hop.id))}`);
    expect(back.statusCode).toBe(302);
    expect(back.headers.location).toBe(chainPath);

    const done = await browse('GET', chainPath);
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('action="https://sp.example.test/slo"');
    expect(done.body).toContain('onload=');
    const response = Buffer.from(
      done.body.match(/name="SAMLResponse" value="([^"]+)"/)![1]!,
      'base64',
    ).toString('utf8');
    expect(response).toContain('InResponseTo="_crm_lr"');
    expect(response).not.toContain('PartialLogout');
    expect(verifyPostSignature(response, [await idpCertificate()])).not.toBeNull();

    const actions = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: { startsWith: 'saml.logout_' } } }),
    );
    expect(actions.map((a) => a.action)).toEqual(['saml.logout_delivered']);

    // Over: the chain cannot be driven again.
    const again = await browse('GET', chainPath);
    expect(again.statusCode).toBe(302);
    expect(again.headers.location).toBe('/logged-out');
  });

  it('answers PartialLogout and names the application when its answer does not hold up', async () => {
    const start = await browse('GET', `/saml/slo?SAMLRequest=${deflated(logoutRequestFromCrm(session))}`);
    const chainPath = start.headers.location as string;
    const hop = await hopToWiki(chainPath);

    // From somebody else, about the wiki's request.
    await browse(
      'GET',
      `/saml/slo?SAMLResponse=${deflated(wikiAnswer(hop.id, { issuer: 'https://evil.example.test' }))}`,
    );
    const done = await browse('GET', chainPath);
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('Not signed out of 1 application: Wiki &lt;b&gt;');
    expect(done.body).not.toContain('onload=');
    expect(done.body).toContain('<button type="submit">Continue</button>');
    const response = Buffer.from(
      done.body.match(/name="SAMLResponse" value="([^"]+)"/)![1]!,
      'base64',
    ).toString('utf8');
    expect(response).toContain('urn:oasis:names:tc:SAML:2.0:status:PartialLogout');

    const row = await withTenant(ctx.tenantId, (tx) =>
      tx.logoutDelivery.findFirstOrThrow({ where: { channel: 'front' } }),
    );
    expect(row.deliveredAt).toBeNull();
    expect(row.lastError).toBe('LogoutResponse Issuer is not https://wiki.example.test/metadata.');
  });

  it('checks a LogoutRequest signature that is present when the SP has a certificate, required or not', async () => {
    await saveSamlConfig(
      ctx.tenantId,
      crmId,
      samlConfig({
        sloUrl: 'https://sp.example.test/slo',
        spCertificates: [spPublicPem],
        wantAuthnRequestsSigned: false,
      }),
      samlKeyOptions,
    );
    const signedBy = (privateKeyPem: string) => {
      const url = new URL(
        redirectBindingUrl({
          destination: `http://${TEST_HOST}/saml/slo`,
          field: 'SAMLRequest',
          xml: logoutRequestFromCrm(session),
          relayState: null,
          signing: { privateKeyPem, certificatePem: '' },
        }),
      );
      return url.pathname + url.search;
    };

    const forged = await browse('GET', signedBy(generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()));
    expect(forged.statusCode).toBeGreaterThanOrEqual(400);
    const live = await withTenant(ctx.tenantId, (tx) => tx.session.count({ where: { revokedAt: null } }));
    expect(live).toBe(1);

    const genuine = await browse('GET', signedBy(spPrivatePem));
    expect(genuine.statusCode).toBe(302);
    expect(genuine.headers.location).toMatch(/^\/saml\/logout\//);
  });

  it('refuses the chain to a browser without its binding cookie', async () => {
    const start = await browse('GET', `/saml/slo?SAMLRequest=${deflated(logoutRequestFromCrm(session))}`);
    const chainPath = start.headers.location as string;
    delete jar.syntra_saml_bind;
    const res = await browse('GET', chainPath);
    expect(res.statusCode).toBe(410);
  });

  it('ignores a LogoutResponse that answers nothing this browser sent', async () => {
    const res = await browse('GET', `/saml/slo?SAMLResponse=${deflated(wikiAnswer('_never_sent'))}`);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/logged-out');
  });

  it('sends the portal sign-out through the wiki, and lists it when the browser never comes back', async () => {
    const out = await browse('POST', '/api/auth/logout');
    expect(out.statusCode).toBe(200);
    const body = out.json() as { ok: boolean; next?: string };
    expect(body.next).toMatch(/^\/saml\/logout\/[0-9a-f-]{36}$/);

    // The CRM has no SOAP endpoint and a browser URL, so it is a hop too.
    const crmFirst = await browse('GET', body.next!);
    expect(crmFirst.statusCode).toBe(200);
    expect(crmFirst.body).toContain('name="SAMLRequest"');
    expect(crmFirst.body).toContain('action="https://sp.example.test/slo"');

    // The browser comes straight back without an answer, then skips the wiki too.
    const hop = await hopToWiki(body.next!);
    expect(hop.signed).toBe(true);
    const done = await browse('GET', body.next!);
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('Not signed out of 2 applications: CRM, Wiki &lt;b&gt;');
    expect(done.body).toContain('href="/login"');
  });

  it('answers the portal sign-out with no next step when no application needs the browser', async () => {
    await withTenant(ctx.tenantId, (tx) => tx.samlSsoSession.deleteMany());
    const out = await browse('POST', '/api/auth/logout');
    expect(out.json()).toEqual({ ok: true });
  });
});
