import { COLLECTIONS } from '../../collections';
import { createBaseSchema } from '../base.schema';
import { objectIdType } from '../common/schema-types';
import { sourceField } from '../common/source-tracking.schema';
import { userIdField } from '../common/user-reference.schema';

/**
 * Nested folders for Documents only.
 * NAS path: novasafe/<userId>/documents/<relativePath>/…
 * `relativePath` is slash-joined sanitized segments (empty = documents root).
 */
const documentFolderDefinition = {
  ...userIdField,
  name: { type: String, required: true },
  color: { type: String, default: null },
  parentId: { type: objectIdType, default: null, sparse: true },
  /** Path under the user's `documents/` dir, e.g. `Tax/2024`. Empty string at root. */
  relativePath: { type: String, default: '' },
  ...sourceField,
};

export const DocumentFolderSchema = createBaseSchema(documentFolderDefinition);
DocumentFolderSchema.index({ userId: 1, parentId: 1, deleted: 1 });
DocumentFolderSchema.index({ userId: 1, relativePath: 1, deleted: 1 });

export const DOCUMENT_FOLDER_MODEL_NAME = 'DocumentFolder';
export const DOCUMENT_FOLDER_COLLECTION = COLLECTIONS.documentFolders;
