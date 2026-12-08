/**
 * Operations that publish no response schema, by `METHOD url`. They are
 * published as "a JSON object".
 *
 * To describe one: add `response` to its description, or `produces` where
 * the answer is not JSON, and delete it here. `openapi.test.ts` fails on a
 * route that is here and described, and on an undescribed route that is not
 * here: a new route ships with its response described.
 *
 * `GET /exports/:id/download` answers with the export's own file, whose
 * content type depends on the kind of export. A description names one type.
 */
export const RESPONSE_UNDESCRIBED: readonly string[] = [
  'GET /api/admin/exports/:id/download',
];
