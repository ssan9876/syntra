import type { PersonSourceDocument } from '../document.js';
import { bambooHrSourceDocument } from './bamboohr.js';
import { personioSourceDocument } from './personio.js';

/**
 * Person source documents that ship with the product, as starting points.
 *
 * Copied into a source's own configuration when an administrator picks one,
 * and edited there, as `BUILTIN_CONNECTOR_DOCUMENTS` are for targets.
 */
export const BUILTIN_PERSON_SOURCE_DOCUMENTS: Record<string, PersonSourceDocument> = {
  bamboohr: bambooHrSourceDocument,
  personio: personioSourceDocument,
};

export { bambooHrSourceDocument, personioSourceDocument };
