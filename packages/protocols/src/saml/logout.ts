import { createSign, randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { xmlAttr, xmlText } from '../xml/escape.js';
import { parseXml, selectElements } from '../xml/parse.js';
import { signFragment } from '../xml/sign.js';
import { verifySignedFragment } from '../xml/verify.js';
import type { SigningMaterial } from './assertion.js';

const SAML_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';
const SAMLP_NS = 'urn:oasis:names:tc:SAML:2.0:protocol';
const SOAP_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
const DSIG_NS = 'http://www.w3.org/2000/09/xmldsig#';
const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
export const SAML_STATUS_SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';
export const SAML_STATUS_PARTIAL_LOGOUT = 'urn:oasis:names:tc:SAML:2.0:status:PartialLogout';
const instant = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
const newId = () => `_${randomUUID()}`;

export interface IncomingLogoutRequest {
  id: string;
  issuer: string;
  nameId: string;
  sessionIndex: string | null;
  destination: string | null;
}

export function parseLogoutRequest(xml: string): IncomingLogoutRequest {
  const doc = parseXml(xml);
  const root = doc.documentElement!;
  if (root.localName !== 'LogoutRequest') {
    throw new Error(`expected a LogoutRequest, got ${root.localName}`);
  }
  const id = root.getAttribute('ID') ?? '';
  if (id === '') throw new Error('LogoutRequest has no ID');

  const [issuerNode] = selectElements(root, "./*[local-name(.)='Issuer']");
  const [nameIdNode] = selectElements(root, "./*[local-name(.)='NameID']");
  const [indexNode] = selectElements(root, "./*[local-name(.)='SessionIndex']");

  const issuer = (issuerNode?.textContent ?? '').trim();
  const nameId = (nameIdNode?.textContent ?? '').trim();
  if (issuer === '') throw new Error('LogoutRequest has no Issuer');
  if (nameId === '') throw new Error('LogoutRequest has no NameID');

  return {
    id,
    issuer,
    nameId,
    sessionIndex: (indexNode?.textContent ?? '').trim() || null,
    destination: root.getAttribute('Destination'),
  };
}

export function buildLogoutRequest(input: {
  idpEntityId: string;
  destination: string;
  nameId: string;
  nameIdFormat: string;
  sessionIndex: string;
  now: Date;
}): { id: string; xml: string } {
  const id = newId();
  return {
    id,
    xml:
      `<samlp:LogoutRequest xmlns:samlp="${SAMLP_NS}" xmlns:saml="${SAML_NS}" ID="${id}" Version="2.0" IssueInstant="${instant(
        input.now,
      )}" Destination="${xmlAttr(input.destination)}">` +
      `<saml:Issuer>${xmlText(input.idpEntityId)}</saml:Issuer>` +
      `<saml:NameID Format="${xmlAttr(input.nameIdFormat)}">${xmlText(input.nameId)}</saml:NameID>` +
      `<samlp:SessionIndex>${xmlText(input.sessionIndex)}</samlp:SessionIndex>` +
      `</samlp:LogoutRequest>`,
  };
}

export function buildLogoutResponse(input: {
  idpEntityId: string;
  destination: string;
  inResponseTo: string;
  success: boolean;
  /**
   * Another service provider could not be signed out. The session at Syntra
   * did end, so the top-level code stays Success and PartialLogout is the
   * second-level code (SAML 2.0 Core 3.7.3.2).
   */
  partial?: boolean;
  now: Date;
}): string {
  const status = input.success
    ? SAML_STATUS_SUCCESS
    : 'urn:oasis:names:tc:SAML:2.0:status:Requester';
  const code =
    input.success && input.partial
      ? `<samlp:StatusCode Value="${status}"><samlp:StatusCode Value="${SAML_STATUS_PARTIAL_LOGOUT}"/></samlp:StatusCode>`
      : `<samlp:StatusCode Value="${status}"/>`;
  return (
    `<samlp:LogoutResponse xmlns:samlp="${SAMLP_NS}" xmlns:saml="${SAML_NS}" ID="${newId()}" Version="2.0" IssueInstant="${instant(
      input.now,
    )}" Destination="${xmlAttr(input.destination)}" InResponseTo="${xmlAttr(input.inResponseTo)}">` +
    `<saml:Issuer>${xmlText(input.idpEntityId)}</saml:Issuer>` +
    `<samlp:Status>${code}</samlp:Status>` +
    `</samlp:LogoutResponse>`
  );
}

/**
 * Signs a LogoutRequest or LogoutResponse with an enveloped signature, for the
 * HTTP-POST and SOAP bindings.
 *
 * `signFragment` is the one signer: the parameters the assertion is signed
 * with (RSA-SHA256, exclusive canonicalization, SHA-256 digest), and the
 * signature goes after the root's own Issuer where the schema puts it. The
 * HTTP-Redirect binding does not carry an enveloped signature: its signature
 * covers the query string, see `redirectBindingUrl`.
 */
export function signLogoutMessage(xml: string, key: SigningMaterial): string {
  const root = parseXml(xml).documentElement!.localName;
  if (root !== 'LogoutRequest' && root !== 'LogoutResponse') {
    throw new Error(`expected a LogoutRequest or LogoutResponse, got ${root}`);
  }
  return signFragment(xml, {
    privateKeyPem: key.privateKeyPem,
    certificatePem: key.certificatePem,
    referenceXPath: `/*[local-name(.)='${root}']`,
    insertAfterXPath: `/*[local-name(.)='${root}']/*[local-name(.)='Issuer']`,
  });
}

/** The auto-post form used for both logout directions on the POST binding. */
export function logoutPostForm(input: {
  destination: string;
  field: 'SAMLRequest' | 'SAMLResponse';
  xml: string;
  relayState: string | null;
  /**
   * HTML placed above the form. When given, the form is not submitted
   * automatically: the page waits for the Continue button, so the notice can
   * be read. The caller escapes it.
   */
  notice?: string;
}): string {
  const relay =
    input.relayState === null
      ? ''
      : `<input type="hidden" name="RelayState" value="${xmlAttr(input.relayState)}"/>`;
  const auto = input.notice === undefined;
  return (
    `<!doctype html><html><head><meta charset="utf-8"><title>Signing you out</title></head>` +
    (auto ? `<body onload="document.forms[0].submit()">` : `<body>${input.notice}`) +
    `<form method="post" action="${xmlAttr(input.destination)}">` +
    `<input type="hidden" name="${input.field}" value="${xmlAttr(
      Buffer.from(input.xml, 'utf8').toString('base64'),
    )}"/>` +
    relay +
    (auto
      ? `<noscript><button type="submit">Continue</button></noscript>`
      : `<button type="submit">Continue</button>`) +
    `</form></body></html>`
  );
}

/**
 * The HTTP-Redirect form of a logout message: a URL to send the browser to.
 *
 * The message is DEFLATE-compressed with no zlib header, base64-encoded and
 * carried as a query parameter, which is the encoding SAML 2.0 Bindings
 * section 3.4.4.1 specifies and the mirror image of `decodeRedirectMessage`.
 *
 * With `signing`, the binding's own signature is added: RSA-SHA256 over the
 * exact bytes `SAMLRequest=...&RelayState=...&SigAlg=...` (3.4.4.1). The
 * query is assembled here by hand rather than through `URLSearchParams`
 * because the bytes signed and the bytes sent must be the same string, and
 * `verifyRedirectSignature` on the far side checks exactly that.
 *
 * Existing query parameters on the destination are preserved: a service
 * provider is entitled to register an endpoint that carries one.
 */
export function redirectBindingUrl(input: {
  destination: string;
  field: 'SAMLRequest' | 'SAMLResponse';
  xml: string;
  relayState: string | null;
  signing?: SigningMaterial | undefined;
}): string {
  const url = new URL(input.destination);
  const parts = [
    `${input.field}=${encodeURIComponent(
      deflateRawSync(Buffer.from(input.xml, 'utf8')).toString('base64'),
    )}`,
  ];
  if (input.relayState !== null) {
    parts.push(`RelayState=${encodeURIComponent(input.relayState)}`);
  }
  if (input.signing) {
    parts.push(`SigAlg=${encodeURIComponent(RSA_SHA256)}`);
    const signature = createSign('RSA-SHA256')
      .update(parts.join('&'))
      .sign(input.signing.privateKeyPem)
      .toString('base64');
    parts.push(`Signature=${encodeURIComponent(signature)}`);
  }
  const query = parts.join('&');
  const base = `${url.origin}${url.pathname}`;
  return url.search === '' ? `${base}?${query}` : `${base}${url.search}&${query}`;
}

/** The unsigned HTTP-Redirect URL. */
export function logoutRedirectUrl(input: {
  destination: string;
  field: 'SAMLRequest' | 'SAMLResponse';
  xml: string;
  relayState: string | null;
}): string {
  return redirectBindingUrl(input);
}

export interface IncomingLogoutResponse {
  id: string;
  inResponseTo: string;
  issuer: string;
  destination: string | null;
  /** The top-level StatusCode. */
  status: string;
  /** The second-level StatusCode, when there is one. */
  subStatus: string | null;
}

function readLogoutResponse(root: Element): IncomingLogoutResponse {
  if (root.localName !== 'LogoutResponse') {
    throw new Error(`expected a LogoutResponse, got ${root.localName}`);
  }
  const id = root.getAttribute('ID') ?? '';
  if (id === '') throw new Error('LogoutResponse has no ID');
  const inResponseTo = root.getAttribute('InResponseTo') ?? '';
  if (inResponseTo === '') throw new Error('LogoutResponse has no InResponseTo');

  const [issuerNode] = selectElements(root, "./*[local-name(.)='Issuer']");
  const issuer = (issuerNode?.textContent ?? '').trim();
  if (issuer === '') throw new Error('LogoutResponse has no Issuer');

  const [top] = selectElements(
    root,
    "./*[local-name(.)='Status']/*[local-name(.)='StatusCode']",
  );
  const status = (top?.getAttribute('Value') ?? '').trim();
  if (status === '') throw new Error('LogoutResponse has no StatusCode');
  const [second] = top ? selectElements(top, "./*[local-name(.)='StatusCode']") : [];

  return {
    id,
    inResponseTo,
    issuer,
    destination: root.getAttribute('Destination'),
    status,
    subStatus: (second?.getAttribute('Value') ?? '').trim() || null,
  };
}

/**
 * Reads a LogoutResponse. Nothing here is trusted: the caller matches
 * InResponseTo to a request it sent, the Issuer to that request's service
 * provider, and checks the signature before acting on any of it. When a
 * signature was checked, the caller passes the VERIFIED bytes
 * (`verifyPostSignature`'s return), never the document that arrived.
 */
export function parseLogoutResponse(xml: string): IncomingLogoutResponse {
  return readLogoutResponse(parseXml(xml).documentElement!);
}

/** A SAML message wrapped for the SOAP binding (SAML 2.0 Bindings 3.2). */
export function soapEnvelope(xml: string): string {
  return (
    `<soap-env:Envelope xmlns:soap-env="${SOAP_NS}">` +
    `<soap-env:Body>${xml}</soap-env:Body></soap-env:Envelope>`
  );
}

/**
 * The LogoutResponse in a SOAP reply, and whether its signature was checked.
 *
 * Exactly one element in the Body, and it must be the LogoutResponse: a Body
 * carrying two gives a reader a choice, and a choice is what a wrapping attack
 * needs. A SOAP Fault is an error.
 *
 * A signature, when present and the service provider has certificates, must
 * verify, and the fields are then read from the verified bytes only. One that
 * does not verify is a refusal, never "treat as unsigned". With no signature
 * the answer rests on the TLS connection Syntra opened to the address the
 * administrator configured, which is what the SOAP binding provides
 * (Bindings 3.2.2.2).
 */
export function readSoapLogoutResponse(
  body: string,
  certificates: string[],
): { response: IncomingLogoutResponse; signatureChecked: boolean } {
  const doc = parseXml(body);
  const envelope = doc.documentElement!;
  if (envelope.localName !== 'Envelope' || envelope.namespaceURI !== SOAP_NS) {
    throw new Error('the answer is not a SOAP 1.1 envelope');
  }
  const bodies = selectElements(envelope, "./*[local-name(.)='Body']");
  if (bodies.length !== 1) throw new Error('the SOAP envelope has no single Body');
  const children = selectElements(bodies[0]!, './*');
  if (children.length !== 1) {
    throw new Error('the SOAP Body does not hold exactly one element');
  }
  const element = children[0]!;
  if (element.localName === 'Fault') {
    throw new Error('the service provider answered with a SOAP Fault');
  }
  if (element.localName !== 'LogoutResponse' || element.namespaceURI !== SAMLP_NS) {
    throw new Error(`expected a LogoutResponse, got ${element.localName}`);
  }

  const signed =
    selectElements(
      element,
      `./*[local-name(.)='Signature' and namespace-uri(.)='${DSIG_NS}']`,
    ).length > 0;
  if (signed && certificates.length > 0) {
    const verified = verifySignedFragment(body, element, certificates);
    if (verified === null) throw new Error('the LogoutResponse signature does not verify');
    return { response: parseLogoutResponse(verified), signatureChecked: true };
  }
  return { response: readLogoutResponse(element), signatureChecked: false };
}
