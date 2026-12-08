import { acceptHostKeyRequest, applyImportRunRequest, cancelRunRequest, createPersonSourceRequest, idParam, resolveDuplicateReviewRequest, setPersonMappingsRequest, unlinkPersonSourceRequest, updatePersonSourceRequest, validatePersonSourceDocumentRequest } from '@syntra/contracts';
import { confirmQuery, sourceIdQuery } from './list-query.js';
import {
  createReferenceValueRequest,
  duplicateReviewListQuery,
  referenceValueListQuery,
  setReferenceValueActiveRequest,
  sourceLinkListQuery,
} from './person-sources.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getIdentityReferenceValuesResponse,
  postIdentityReferenceValuesResponse,
  patchIdentityReferenceValuesByIdResponse,
  getPersonDuplicateReviewsResponse,
  getPersonSourceLinksResponse,
  getPersonSourcesResponse,
  getPersonSourcesMappingDefaultsResponse,
  getPersonSourcesSourceDocumentsResponse,
  postPersonSourcesSourceDocumentsValidateResponse,
  getPersonSourcesByIdResponse,
  postPersonSourcesResponse,
  patchPersonSourcesByIdResponse,
  deletePersonSourcesByIdResponse,
  postPersonSourcesByIdTestResponse,
  postPersonSourcesByIdHostKeyResponse,
  getPersonSourcesByIdMappingsResponse,
  putPersonSourcesByIdMappingsResponse,
  postPersonSourcesByIdRunResponse,
  getPersonImportRunsResponse,
  getPersonImportRunsByIdResponse,
  postPersonImportRunsByIdApplyResponse,
  postPersonImportRunsByIdCancelResponse,
  postPersonImportRunsByRunIdChangesByIdSkipResponse,
  postPersonDuplicateReviewsByIdResolveResponse,
  deletePersonSourceLinksByIdResponse,
} from './person-sources.responses.js';

/** The OpenAPI description of the routes in `person-sources.ts`. See openapi/describe.ts. */
export const personSourcesOpenApi = describeAdminRoutes('HR sources', {
  'GET /identity-reference-values': {
    response: getIdentityReferenceValuesResponse,
    summary: 'List governed department and location values',
    query: referenceValueListQuery,
  },
  'POST /identity-reference-values': {
    response: postIdentityReferenceValuesResponse,
    summary: 'Add a governed department or location value',
    description:
      'Once a kind has at least one active value, HR import rows naming a value outside the list are withheld for review rather than applied.',
    body: createReferenceValueRequest,
    status: 201,
  },
  'PATCH /identity-reference-values/:id': {
    response: patchIdentityReferenceValuesByIdResponse,
    summary: 'Enable or disable a governed reference value',
    body: setReferenceValueActiveRequest,
    params: idParam,
  },
  'GET /person-duplicate-reviews': {
    response: getPersonDuplicateReviewsResponse,
    summary: 'List duplicate-person reviews raised by HR imports',
    query: duplicateReviewListQuery,
  },
  'POST /person-duplicate-reviews/:id/resolve': {
    summary: 'Resolve a duplicate-person review',
    description:
      'Skip the incoming source record, or link it to the existing person. No resolution merges or deletes a person. `keep_separate` is refused with `email-in-use`: two people cannot share a business email.',
    body: resolveDuplicateReviewRequest,
    params: idParam,
    response: postPersonDuplicateReviewsByIdResolveResponse,
  },
  'GET /person-source-links': {
    response: getPersonSourceLinksResponse,
    summary: 'List links between persons and HR source records',
    query: sourceLinkListQuery,
  },
  'DELETE /person-source-links/:id': {
    summary: 'Remove a link between a person and an HR source record',
    description: 'Requires a recorded reason in the body. Both the person and their contracts are kept.',
    body: unlinkPersonSourceRequest,
    params: idParam,
    response: deletePersonSourceLinksByIdResponse,
  },
  'GET /person-sources': { response: getPersonSourcesResponse, summary: 'List HR sources' },
  'GET /person-sources/mapping-defaults': {
    response: getPersonSourcesMappingDefaultsResponse,
    summary: 'Read the person and contract fields an HR mapping may write',
  },
  'GET /person-sources/source-documents': {
    response: getPersonSourcesSourceDocumentsResponse,
    summary: 'List the HR source types and the built-in person source documents',
    description:
      'Constants shipped with the product; placeholders in them such as `{clientId}` are for the administrator to replace.',
  },
  'POST /person-sources/source-documents/validate': {
    response: postPersonSourcesSourceDocumentsValidateResponse,
    summary: 'Check a person source document without saving it',
    body: validatePersonSourceDocumentRequest,
  },
  'GET /person-sources/:id': { response: getPersonSourcesByIdResponse, summary: 'Read an HR source and how many persons it owns', params: idParam },
  'POST /person-sources': {
    response: postPersonSourcesResponse,
    summary: 'Create an HR source',
    description:
      '`type` is `sftpDelimited` (a delimited file over SFTP) or `httpJson` (a JSON HTTP API; `config.document` is a person source document, and its `baseUrl` must start with `https://`). The credential is stored encrypted and is never returned.',
    body: createPersonSourceRequest,
    status: 201,
  },
  'PATCH /person-sources/:id': {
    response: patchPersonSourcesByIdResponse,
    summary: 'Update an HR source',
    description:
      "Changing the base URL origin or the authentication of an `httpJson` source without sending `credential` answers 400 `credential-required`. An update with `credential` or `config` is held for a second administrator when the tenant holds directory source and HR source credentials.",
    body: updatePersonSourceRequest,
    params: idParam,
    heldForApproval: true,
  },
  'DELETE /person-sources/:id': {
    response: deletePersonSourcesByIdResponse,
    summary: 'Delete an HR source',
    description:
      'A source that still owns persons answers 409 `source-owns-people` unless `?confirm=true` is sent, which releases them. Answers with what was released.',
    query: confirmQuery,
    params: idParam,
  },
  'POST /person-sources/:id/test': {
    response: postPersonSourcesByIdTestResponse,
    summary: 'Test the connection of a saved HR source',
    description:
      'Uses the saved configuration only. The answer names the columns a mapping can choose from. For an SFTP source it includes the host key the server presented, for pinning with the host-key operation.',
    params: idParam,
  },
  'POST /person-sources/:id/host-key': {
    response: postPersonSourcesByIdHostKeyResponse,
    summary: "Pin the SFTP host key an HR source's server presented",
    description:
      'Send back the fingerprint the connection test reported, so the key pinned is the one that was shown. Replacing an already pinned, different key is refused; clear the pin by editing the source instead.',
    body: acceptHostKeyRequest,
    params: idParam,
  },
  'GET /person-sources/:id/mappings': { response: getPersonSourcesByIdMappingsResponse, summary: "Read an HR source's field mappings", params: idParam },
  'PUT /person-sources/:id/mappings': {
    response: putPersonSourcesByIdMappingsResponse,
    summary: "Replace an HR source's field mappings",
    body: setPersonMappingsRequest,
    params: idParam,
  },
  'POST /person-sources/:id/run': {
    response: postPersonSourcesByIdRunResponse,
    summary: 'Start an HR import run now',
    description:
      'Queues a background run and answers 202 with the run record; follow it with `GET /api/admin/person-import-runs/{id}`. Answers 503 when the job scheduler is not running.',
    params: idParam,
    status: 202,
  },
  'GET /person-import-runs': { response: getPersonImportRunsResponse, summary: 'List HR import runs, optionally for one source', query: sourceIdQuery },
  'GET /person-import-runs/:id': { response: getPersonImportRunsByIdResponse, summary: 'Read an HR import run and its proposed changes', params: idParam },
  'POST /person-import-runs/:id/apply': {
    response: postPersonImportRunsByIdApplyResponse,
    summary: 'Apply the proposed changes of an HR import run',
    description:
      'Applies every proposed change, or only those named in `only`. A run whose change volume tripped the safety threshold answers 409 `run-blocked` until it is applied with `confirm: true`.',
    body: applyImportRunRequest,
    params: idParam,
  },
  'POST /person-import-runs/:id/cancel': {
    response: postPersonImportRunsByIdCancelResponse,
    summary: 'Cancel an HR import run',
    description:
      'A queued or review-pending run is cancelled at once and its open duplicate reviews closed. A run reading the file or applying changes stops at its next checkpoint, between two changes, so the answer may be `requested`.',
    body: cancelRunRequest,
    params: idParam,
  },
  'POST /person-import-runs/:runId/changes/:id/skip': {
    response: postPersonImportRunsByRunIdChangesByIdSkipResponse,
    summary: 'Skip one proposed change of an HR import run',
    description: 'Only a change still `proposed` can be skipped; anything else answers 409 `change-not-proposed`.',
  },
});
