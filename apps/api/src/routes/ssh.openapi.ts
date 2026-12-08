import {
  idParam,
  sshCaResponse,
  sshCaRotateRequest,
  sshCertificateListResponse,
  sshConfigRequest,
  sshConfigResponse,
  sshServerTokenResponse,
} from '@syntra/contracts';
import { describeAdminRoutes } from '../openapi/describe.js';
import { sshCertificateParams } from './ssh.js';
import {
  postSshCaRotateResponse,
} from './ssh.responses.js';

/** The OpenAPI description of the administration routes in `ssh.ts`. */
export const sshOpenApi = describeAdminRoutes('SSH certificates', {
  'GET /applications/:id/ssh': {
    summary: "Read an SSH application's certificate settings",
    description: 'With the `sshd_config` lines for its servers and the addresses servers fetch the revoked keys and CA keys from.',
    params: idParam,
    response: sshConfigResponse,
  },
  'PUT /applications/:id/ssh': {
    summary: "Set an SSH application's principals, lifetime, extensions and source addresses",
    description:
      'Fields left out keep their value; on the first save they take the defaults: principal `{login}@{application}`, 8 hours, `permit-pty` only, no source addresses, no fresh second factor. The lifetime is 5 to 1440 minutes.',
    body: sshConfigRequest,
    params: idParam,
    response: sshConfigResponse,
  },
  'POST /applications/:id/ssh/server-token': {
    summary: "Make an SSH application's server token",
    description:
      "The token its servers send to fetch the revoked keys and CA keys. Shown once; the previous one stops working. Needs a console session from the last 10 minutes.",
    params: idParam,
    response: sshServerTokenResponse,
    returnedOnce: ['token'],
    status: 201,
  },
  'GET /ssh/ca': {
    summary: "Read the tenant's SSH user CA public keys",
    description:
      'The active key, and an outgoing one until its overlap ends, as the `TrustedUserCAKeys` file. The private key is never returned. Empty until the CA is made.',
    response: sshCaResponse,
  },
  'POST /ssh/ca': {
    summary: "Make the tenant's SSH user CA",
    description: 'Before the first certificate, so servers can trust it first. Does nothing when the CA exists.',
    status: 204,
  },
  'POST /ssh/ca/rotate': {
    response: postSshCaRotateResponse,
    summary: "Rotate the tenant's SSH user CA",
    description:
      'New certificates are signed by a new key. The old key stays in the CA keys for `overlapDays` (1 to 30, default 7). Needs a console session from the last 10 minutes.',
    body: sshCaRotateRequest,
  },
  'GET /users/:id/ssh-certificates': {
    summary: "List a login's SSH certificates that have not expired",
    description: 'Revoked ones included, with the reason. Certificates whose holder lost the access are revoked first.',
    params: idParam,
    response: sshCertificateListResponse,
  },
  'DELETE /users/:id/ssh-certificates/:certificateId': {
    summary: 'Revoke an SSH certificate',
    description: "It is in the tenant's revoked keys from the next fetch.",
    params: sshCertificateParams,
    status: 204,
  },
});
