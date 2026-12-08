import { contractParams, createContractRequest, createPersonRequest, deactivatePersonRequest, idParam, importRequest, linkUserRequest, patchContractRequest, patchPersonRequest } from '@syntra/contracts';
import { statusPageQuery } from './list-query.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  postPersonsByIdDeactivateResponse,
  getPersonsResponse,
  getPersonsByIdResponse,
  getPersonsByIdAccessResponse,
  postPersonsResponse,
  postPersonsByIdContractsResponse,
  postPersonsImportResponse,
  patchPersonsByIdResponse,
  patchPersonsByIdContractsBySequenceResponse,
  postPersonsByIdReactivateResponse,
} from './persons.responses.js';

/** The OpenAPI description of the routes in `persons.ts`. See openapi/describe.ts. */
export const personsOpenApi = describeAdminRoutes('Persons', {
  'POST /persons/:id/deactivate': {
    response: postPersonsByIdDeactivateResponse,
    summary: 'Deactivate a person',
    description:
      "Deactivates the person record only; the person's user accounts are left alone and are deactivated separately.",
    body: deactivatePersonRequest,
    params: idParam,
  },
  'POST /persons/:id/reactivate': { summary: 'Reactivate a deactivated person', params: idParam, response: postPersonsByIdReactivateResponse },
  'GET /persons': {
    response: getPersonsResponse,
    summary: 'List persons',
    description: 'The private `personalEmail` field is omitted unless the caller also holds `identity.sensitive.read`.',
    query: statusPageQuery,
  },
  'GET /persons/:id': {
    response: getPersonsByIdResponse,
    summary: 'Get a person',
    description: 'The private `personalEmail` field is omitted unless the caller also holds `identity.sensitive.read`.',
    params: idParam,
  },
  'GET /persons/:id/access': {
    response: getPersonsByIdAccessResponse,
    summary: "Explain a person's access in every target system",
    params: idParam,
  },
  'POST /persons': {
    response: postPersonsResponse,
    summary: 'Create a person',
    description:
      'A `businessEmail` another person already has, in any case, is refused with `email-in-use` (409), whatever `allowDuplicate` says.',
    body: createPersonRequest,
    status: 201,
  },
  'POST /persons/:id/contracts': {
    response: postPersonsByIdContractsResponse,
    summary: 'Add a contract to a person',
    body: createContractRequest,
    params: idParam,
    status: 201,
  },
  'POST /persons/:id/link-user': {
    summary: 'Link a user account to a person',
    description:
      "The account's email becomes the person's `businessEmail` when they have one. Refused with `email-in-use` when another unlinked active local account already has that address.",
    body: linkUserRequest,
    params: idParam,
    status: 204,
  },
  'POST /persons/:id/unlink-user': {
    summary: 'Unlink a user account from a person',
    description:
      'The account keeps its password, tokens and status; it stops belonging to the person, so the leaver of that person no longer disables it. Refused with `not-linked` when the account is not linked to this person.',
    body: linkUserRequest,
    params: idParam,
    status: 204,
  },
  'POST /persons/import': {
    response: postPersonsImportResponse,
    summary: 'Import persons from CSV',
    description:
      'The CSV travels as a string in the JSON body. A file with no usable rows is refused with a `csv-invalid` problem listing the row errors; rows naming a person owned by an HR source, and rows whose business email another person has, are refused rather than applied.',
    body: importRequest,
  },
  'PATCH /persons/:id': {
    response: patchPersonsByIdResponse,
    summary: 'Update a person',
    description:
      "For a source-owned person, fields the source maps are refused, because the next import would revert them. A `businessEmail` another person has is refused with `email-in-use`; a new one is carried onto the person's linked accounts.",
    body: patchPersonRequest,
    params: idParam,
  },
  'PATCH /persons/:id/contracts/:sequence': {
    response: patchPersonsByIdContractsBySequenceResponse,
    summary: "Update one of a person's contracts",
    body: patchContractRequest,
    params: contractParams,
  },
});
