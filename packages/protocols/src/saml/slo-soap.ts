import {
  classifyStatus,
  guardedFetch,
  type GuardedFetch,
  type SamlLogoutAttempt,
  type SamlLogoutAttemptInput,
  type SamlLogoutSender,
} from '@syntra/core';
import {
  SAML_STATUS_SUCCESS,
  buildLogoutRequest,
  readSoapLogoutResponse,
  signLogoutMessage,
  soapEnvelope,
} from './logout.js';

/** How long one SOAP logout may take. The webhook sender's budget. */
export const SOAP_LOGOUT_TIMEOUT_MS = 10_000;

/** A LogoutResponse is a few hundred bytes. Anything far larger is not one. */
const MAX_ANSWER_BYTES = 64 * 1024;

/**
 * The SAML back-channel logout sender: a signed LogoutRequest, posted over
 * the SOAP binding to the service provider's SOAP single logout URL, and its
 * LogoutResponse read back.
 *
 * Through `guardedFetch`, like every administrator-supplied address: every
 * resolved address is classified, the socket is pinned to the one checked,
 * redirects are refused, and in demo mode it refuses before any lookup. The
 * answer is read only to decide the outcome; none of its text reaches the row,
 * which holds a sentence of ours.
 *
 * The answer must be a LogoutResponse to THIS request (InResponseTo), from
 * this service provider (Issuer), with status Success. Anything else is a
 * failure that retrying will not change, so it is permanent; an HTTP status
 * that the webhook policy retries is retried here too.
 */
export function soapLogoutSender(options: {
  allowPrivateAddresses: boolean;
  /** For tests. Defaults to `guardedFetch`. */
  fetch?: GuardedFetch;
}): SamlLogoutSender {
  const send =
    options.fetch ??
    guardedFetch({
      allowPrivateAddresses: options.allowPrivateAddresses,
      timeoutMs: SOAP_LOGOUT_TIMEOUT_MS,
      maxBytes: MAX_ANSWER_BYTES,
    });

  return async (input: SamlLogoutAttemptInput): Promise<SamlLogoutAttempt> => {
    const request = buildLogoutRequest({
      idpEntityId: input.idpEntityId,
      destination: input.destination,
      nameId: input.nameId,
      nameIdFormat: input.nameIdFormat,
      sessionIndex: input.sessionIndex,
      now: input.now,
    });
    const body = soapEnvelope(signLogoutMessage(request.xml, input.key));

    let status: number;
    let text: string;
    try {
      const response = await send(input.destination, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'text/xml; charset=utf-8',
          soapaction: '"http://www.oasis-open.org/committees/security"',
          'user-agent': 'Syntra',
          'cache-control': 'no-cache, no-store',
        },
        signal: AbortSignal.timeout(SOAP_LOGOUT_TIMEOUT_MS),
      });
      status = response.status;
      text = await response.text();
    } catch (cause) {
      return {
        requestId: request.id,
        status: null,
        delivered: false,
        error: cause instanceof Error ? cause.message : String(cause),
        permanent: false,
      };
    }

    const classified = classifyStatus(status);
    if (classified !== 'delivered') {
      return {
        requestId: request.id,
        status,
        delivered: false,
        error: `Service provider answered HTTP ${status}.`,
        permanent: classified === 'permanent',
      };
    }

    const refuse = (error: string): SamlLogoutAttempt => ({
      requestId: request.id,
      status,
      delivered: false,
      error,
      permanent: true,
    });

    let answer;
    try {
      answer = readSoapLogoutResponse(text, input.spCertificates).response;
    } catch (cause) {
      return refuse(
        `Answer is not a usable LogoutResponse: ${cause instanceof Error ? cause.message : 'unreadable'}.`,
      );
    }
    if (answer.inResponseTo !== request.id) {
      return refuse('LogoutResponse answers a different request (InResponseTo).');
    }
    if (answer.issuer !== input.spEntityId) {
      return refuse(`LogoutResponse Issuer is not ${input.spEntityId}.`);
    }
    if (answer.status !== SAML_STATUS_SUCCESS) {
      return refuse(`Service provider answered status ${answer.status}.`);
    }
    return { requestId: request.id, status, delivered: true };
  };
}
