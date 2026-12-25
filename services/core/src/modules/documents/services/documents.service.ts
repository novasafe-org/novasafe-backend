import crypto from 'crypto';
import { ObjectId } from '../../../database/object-id';
import { COLLECTIONS } from '../../../database/collections';
import { getNativeMongo } from '../../../database/adapters/native-mongo.adapter';
import {
  buildDocumentsDirectoryPath,
  safeStorageDeleteBestEffort,
  safeStorageDownload,
  safeStorageUpload,
  sanitizeFilename,
  StorageError,
  StorageErrorCodes,
  validateUploadPayload,
} from '../../../shared/storage';
import {
  hasDocumentMetadataChanges,
  prepareDocumentMetadataUpdate,
} from './documents-update.helpers';
import { assertDocumentFolderOwned } from './document-folders.service';

const db = getNativeMongo();

const userFilter = (userId: string) => ({
  $or: [{ userId: new ObjectId(userId) }, { userId }],
});

const activeFilter = (userId: string, extra: Record<string, unknown> = {}) => ({
  ...userFilter(userId),
  deleted: { $ne: true },
  ...extra,
});

export type DocumentResponse = {
  id: string;
  title: string;
  mimeType: string | null;
  sizeBytes: number;
  storageKey: string | null;
  checksum: string | null;
  folderId: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export const toDocumentResponse = (doc: Record<string, unknown>): DocumentResponse => ({
  id: String((doc as { _id?: { toString?: () => string } })._id?.toString?.() || doc.id || ''),
  title: String(doc.title || ''),
  mimeType: doc.mimeType != null ? String(doc.mimeType) : null,
  sizeBytes: Number(doc.sizeBytes || 0),
  storageKey: doc.storageKey != null ? String(doc.storageKey) : null,
  checksum: doc.checksum != null ? String(doc.checksum) : null,
  folderId: doc.folderId != null ? String(doc.folderId) : null,
  createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : undefined,
  updatedAt: doc.updatedAt ? new Date(doc.updatedAt as string | Date).toISOString() : undefined,
});

export const listDocuments = async (
  userId: string,
  opts?: { folderId?: string; onlyUnfiled?: boolean; limit?: number; offset?: number },
): Promise<DocumentResponse[]> => {
  const extra: Record<string, unknown> = {};
  if (opts?.folderId) {
    if (!ObjectId.isValid(opts.folderId)) {
      throw new StorageError('Invalid folder id', 400, StorageErrorCodes.DOCUMENT_INVALID_ID);
    }
    extra.folderId = new ObjectId(opts.folderId);
  } else if (opts?.onlyUnfiled) {
    // Documents at the user's documents root (no folder).
    extra.folderId = null;
  }
  // Omit folderId and onlyUnfiled → all documents (legacy list behavior).
  const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 200);
  const offset = Math.max(opts?.offset ?? 0, 0);
  const rows = await db.findMany(COLLECTIONS.documents, activeFilter(userId, extra), {
    sort: { updatedAt: -1 },
    skip: offset,
    limit,
  });
  return rows.map((r) => toDocumentResponse(r as Record<string, unknown>));
};

export const getDocumentById = async (
  userId: string,
  documentId: string,
): Promise<DocumentResponse | null> => {
  if (!ObjectId.isValid(documentId)) {
    throw new StorageError('Invalid document id', 400, StorageErrorCodes.DOCUMENT_INVALID_ID);
  }
  const doc = await db.findOne(
    COLLECTIONS.documents,
    activeFilter(userId, { _id: new ObjectId(documentId) }),
  );
  if (!doc) return null;
  return toDocumentResponse(doc as Record<string, unknown>);
};

export const uploadDocument = async (
  userId: string,
  input: {
    title?: string;
    filename: string;
    mimeType?: string;
    buffer: Buffer;
    folderId?: string | null;
  },
): Promise<DocumentResponse> => {
  validateUploadPayload({
    filename: input.filename,
    sizeBytes: input.buffer?.length ?? 0,
    mimeType: input.mimeType,
    kind: 'document',
  });

  const folderCheck = await assertDocumentFolderOwned(userId, input.folderId);
  if (folderCheck.ok === false) {
    throw new StorageError(folderCheck.message, 404, StorageErrorCodes.DOCUMENT_INVALID_ID);
  }
  const folderId = folderCheck.folderId;

  const safeName = sanitizeFilename(input.filename);
  // NAS `path` is a directory; SaveUpload appends the filename itself.
  // Pass documents/[folder] only — never a stamped file path.
  const directoryPath = buildDocumentsDirectoryPath(userId, folderCheck.relativePath);
  const stampedFilename = `${Date.now()}-${safeName}`;
  const checksum = crypto.createHash('sha256').update(input.buffer).digest('hex');

  const stored = await safeStorageUpload({
    filename: stampedFilename,
    mimeType: input.mimeType,
    buffer: input.buffer,
    relativePath: directoryPath,
  });

  const now = new Date();
  const title = (input.title || safeName).trim() || safeName;
  const insert = {
    userId: new ObjectId(userId),
    title,
    mimeType: input.mimeType || stored.mimeType || null,
    sizeBytes: input.buffer.length || stored.sizeBytes || 0,
    storageKey: stored.storageKey,
    checksum,
    folderId,
    source: 'mobile',
    deleted: false,
    createdAt: now,
    updatedAt: now,
  };

  const result = await db.insertOne(COLLECTIONS.documents, insert);
  return toDocumentResponse({ ...insert, _id: result.insertedId });
};

/**
 * Update document metadata (title, folder). Does not call object storage.
 */
export const updateDocument = async (
  userId: string,
  documentId: string,
  patch: { title?: string; folderId?: string | null },
): Promise<DocumentResponse> => {
  if (patch.folderId !== undefined && patch.folderId !== null && patch.folderId !== '') {
    const folderCheck = await assertDocumentFolderOwned(userId, patch.folderId);
    if (folderCheck.ok === false) {
      throw new StorageError(folderCheck.message, 404, StorageErrorCodes.DOCUMENT_INVALID_ID);
    }
  }

  const { $set: fields } = prepareDocumentMetadataUpdate(documentId, patch);

  const existing = await db.findOne(
    COLLECTIONS.documents,
    activeFilter(userId, { _id: new ObjectId(documentId) }),
  );
  if (!existing) {
    throw new StorageError('Document not found.', 404, StorageErrorCodes.DOCUMENT_NOT_FOUND);
  }

  if (!hasDocumentMetadataChanges(fields)) {
    return toDocumentResponse(existing as Record<string, unknown>);
  }

  const $set = { ...fields, updatedAt: new Date() };
  const result = await db.updateOne(
    COLLECTIONS.documents,
    { _id: new ObjectId(documentId), ...userFilter(userId), deleted: { $ne: true } },
    { $set },
  );
  if (!result.matchedCount) {
    throw new StorageError('Document not found.', 404, StorageErrorCodes.DOCUMENT_NOT_FOUND);
  }

  const updated = await db.findOne(
    COLLECTIONS.documents,
    activeFilter(userId, { _id: new ObjectId(documentId) }),
  );
  if (!updated) {
    throw new StorageError('Document not found.', 404, StorageErrorCodes.DOCUMENT_NOT_FOUND);
  }
  return toDocumentResponse(updated as Record<string, unknown>);
};

export const downloadDocument = async (
  userId: string,
  documentId: string,
): Promise<{ doc: DocumentResponse; upstream: Response }> => {
  const doc = await getDocumentById(userId, documentId);
  if (!doc?.storageKey) {
    throw new StorageError('Document not found.', 404, StorageErrorCodes.DOCUMENT_NOT_FOUND);
  }
  const upstream = await safeStorageDownload(doc.storageKey);
  return { doc, upstream };
};

export const deleteDocument = async (userId: string, documentId: string): Promise<void> => {
  const doc = await getDocumentById(userId, documentId);
  if (!doc) {
    throw new StorageError('Document not found.', 404, StorageErrorCodes.DOCUMENT_NOT_FOUND);
  }

  // Soft-delete Mongo first so the doc never stays visible if NAS cleanup fails.
  const result = await db.updateOne(
    COLLECTIONS.documents,
    { _id: new ObjectId(documentId), ...userFilter(userId), deleted: { $ne: true } },
    {
      $set: {
        deleted: true,
        deletedAt: new Date(),
        updatedAt: new Date(),
        storageKey: null,
      },
    },
  );
  if (!result.matchedCount) {
    throw new StorageError('Document not found.', 404, StorageErrorCodes.DOCUMENT_NOT_FOUND);
  }

  try {
    const { revokeSharesForDeletedResource } = await import(
      '../../sharing/services/sharing.service'
    );
    await revokeSharesForDeletedResource(userId, documentId, 'document');
  } catch {
    // Best-effort share revoke — document soft-delete already succeeded.
  }

  if (doc.storageKey) {
    await safeStorageDeleteBestEffort(doc.storageKey, {
      userId,
      documentId,
      op: 'deleteDocument',
    });
  }
};
