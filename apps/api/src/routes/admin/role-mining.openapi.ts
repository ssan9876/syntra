import {
  dismissSuggestionBody,
  idParam,
  roleMiningSettingsBody,
  suggestionPeopleQuery,
} from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getGovernRoleMiningResponse,
  putGovernRoleMiningSettingsResponse,
  postGovernRoleMiningRunsResponse,
  postGovernRoleMiningSuggestionsByIdOpenResponse,
  postGovernRoleMiningSuggestionsByIdDismissResponse,
  getGovernRoleMiningDismissalsResponse,
  getGovernRoleMiningSuggestionsByIdPeopleResponse,
} from './role-mining.responses.js';

/** The OpenAPI description of the routes in `role-mining.ts`. See openapi/describe.ts. */
export const roleMiningOpenApi = describeAdminRoutes('Govern', {
  'GET /govern/role-mining': {
    response: getGovernRoleMiningResponse,
    summary: 'Get role-mining settings, the newest analysis run and its suggested rules',
    description:
      'Needs `govern.read` for the whole tenant; an org-unit-scoped holder is refused. Dismissed resources are left out of each suggestion.',
  },
  'PUT /govern/role-mining/settings': {
    response: putGovernRoleMiningSettingsResponse,
    summary: 'Change the role-mining thresholds',
    body: roleMiningSettingsBody,
  },
  'POST /govern/role-mining/runs': {
    response: postGovernRoleMiningRunsResponse,
    summary: 'Start a role-mining analysis over the newest complete snapshot',
    description:
      'Queues the analysis and returns the run. Answers 409 `role-mining-run-in-progress` while another run is queued or running, and 503 `scheduler-unavailable` when no job scheduler is running.',
    status: 202,
  },
  'GET /govern/role-mining/suggestions/:id/people': {
    summary: 'List the people a suggestion describes',
    description:
      '`show=gain` lists the people who lack at least one of its resources: who would gain access if it became a rule. Up to 500 people, with the total.',
    params: idParam,
    query: suggestionPeopleQuery,
    response: getGovernRoleMiningSuggestionsByIdPeopleResponse,
  },
  'POST /govern/role-mining/suggestions/:id/open': {
    response: postGovernRoleMiningSuggestionsByIdOpenResponse,
    summary: 'Get the editor prefill for a suggestion',
    description:
      'Creates nothing. Returns what the business-rule, group-rule or application-assignment editor opens with, and records an audit event. Also needs the permission of that editor. Answers 409 `role-mining-blocked` for a suggestion that conflicts with a segregation-of-duties rule or grants a privileged resource.',
    params: idParam,
  },
  'POST /govern/role-mining/suggestions/:id/dismiss': {
    response: postGovernRoleMiningSuggestionsByIdDismissResponse,
    summary: 'Dismiss a suggestion so later analyses leave it out',
    params: idParam,
    body: dismissSuggestionBody,
  },
  'GET /govern/role-mining/dismissals': { response: getGovernRoleMiningDismissalsResponse, summary: 'List dismissed suggestions' },
  'DELETE /govern/role-mining/dismissals/:id': {
    summary: 'Take back a dismissal',
    params: idParam,
    status: 204,
  },
});
