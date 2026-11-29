import { ObjectId } from '../../../database/object-id';
import { COLLECTIONS } from '../../../database/collections';
import { getNativeMongo } from '../../../database/adapters/native-mongo.adapter';
import {
  StorageError,
  StorageErrorCodes,
  buildDocumentFolderCreateArgs,
  safeStorageEnsureFolder,
  sanitizePathSegment,
} from '../../../shared/storage';

const db = getNativeMongo();

const MAX_FOLDER_NAME_WORDS = 10;

const userFilter = (userId: string) => ({
  $or: [{ userId: new ObjectId(userId) }, { userId }],
});

const activeFilter = (userId: string, extra: Record<string, unknown> = {}) => ({
  $and: [userFilter(userId), { deleted: { $ne: true } }, extra],
});

const HEX_COLOR_RE = /^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})$/;

export const normalizeDocFolderColor = (raw: unknown): string | null => {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim();
  if (!HEX_COLOR_RE.test(value)) return null;
  return value.length === 4
    ? `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`.toUpperCase()
    : value.toUpperCase();
};

/** Folder names may contain at most 10 whitespace-separated words. */
export const validateFolderNameWords = (
  name: string,
): { ok: true; name: string } | { ok: false; message: string } => {
  const trimmed = String(name || '').trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    return { ok: false, message: 'Folder name is required' };
  }
  const words = trimmed.split(' ').filter(Boolean);
  if (words.length > MAX_FOLDER_NAME_WORDS) {
    return {
      ok: false,
      message: `Folder name must be at most ${MAX_FOLDER_NAME_WORDS} words`,
    };
  }
  return { ok: true, name: trimmed };
};

export type DocumentFolderResponse = {
  id: string;
  name: string;
  color: string | null;
  parentId: string | null;
  relativePath: string;
  createdAt?: string;
  updatedAt?: string;
};

export const toDocumentFolderResponse = (
  doc: Record<string, unknown>,
): DocumentFolderResponse => {
  const parentRaw = doc.parentId as { toString?: () => string } | string | null | undefined;
  const parentId =
    parentRaw == null || parentRaw === ''
      ? null
      : String((parentRaw as { toString?: () => string }).toString?.() || parentRaw);
  return {
    id: String((doc as { _id?: { toString?: () => string } })._id?.toString?.() || doc.id || ''),
    name: String(doc.name || ''),
    color: normalizeDocFolderColor(doc.color),
    parentId,
    relativePath: String(doc.relativePath || ''),
    createdAt: doc.createdAt ? new Date(doc.createdAt as string | Date).toISOString() : undefined,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt as string | Date).toISOString() : undefined,
  };
};

export const getDocumentFolderById = async (
  userId: string,
  id: string,
): Promise<(DocumentFolderResponse & { _id: ObjectId }) | null> => {
  if (!ObjectId.isValid(id)) return null;
  const doc = await db.findOne(
    COLLECTIONS.documentFolders,
    activeFilter(userId, { _id: new ObjectId(id) }),
  );
  if (!doc) return null;
  const resp = toDocumentFolderResponse(doc as Record<string, unknown>);
  return { ...resp, _id: new ObjectId(id) };
};

export const assertDocumentFolderOwned = async (
  userId: string,
  folderId: string | null | undefined,
): Promise<
  | { ok: true; folderId: ObjectId | null; relativePath: string }
  | { ok: false; message: string }
> => {
  if (folderId == null || folderId === '') {
    return { ok: true, folderId: null, relativePath: '' };
  }
  if (!ObjectId.isValid(folderId)) {
    return { ok: false, message: 'Invalid folder id' };
  }
  const folder = await getDocumentFolderById(userId, folderId);
  if (!folder) {
    return { ok: false, message: 'Document folder not found' };
  }
  return { ok: true, folderId: folder._id, relativePath: folder.relativePath };
};

const rootParentClause = {
  $or: [{ parentId: null }, { parentId: { $exists: false } }],
};

/**
 * List document folders.
 * - `all: true` → every folder for the user (pickers / move).
 * - else children of `parentId` (omit/null = documents root).
 */
export const listDocumentFolders = async (
  userId: string,
  opts?: { parentId?: string | null; all?: boolean },
): Promise<DocumentFolderResponse[]> => {
  let clause: Record<string, unknown> = {};
  if (!opts?.all) {
    const parentId = opts?.parentId;
    if (parentId == null || parentId === '' || parentId === 'root') {
      clause = rootParentClause;
    } else {
      if (!ObjectId.isValid(parentId)) {
        throw new StorageError('Invalid folder id', 400, StorageErrorCodes.DOCUMENT_INVALID_ID);
      }
      clause = { parentId: new ObjectId(parentId) };
    }
  }

  const rows = await db.findMany(COLLECTIONS.documentFolders, activeFilter(userId, clause), {
    sort: opts?.all ? { relativePath: 1, name: 1 } : { name: 1 },
    limit: 500,
  });
  return rows.map((r) => toDocumentFolderResponse(r as Record<string, unknown>));
};

export const createDocumentFolder = async (
  userId: string,
  input: { name: string; color?: string | null; parentId?: string | null },
): Promise<
  { ok: true; folder: DocumentFolderResponse } | { ok: false; message: string; status?: number }
> => {
  const nameCheck = validateFolderNameWords(input.name);
  if (nameCheck.ok === false) {
    return { ok: false, message: nameCheck.message, status: 400 };
  }

  let color: string | null = null;
  if (input.color !== undefined && input.color !== null && String(input.color).trim() !== '') {
    color = normalizeDocFolderColor(input.color);
    if (!color) {
      return {
        ok: false,
        message: 'color must be a hex value like #E8F0EB',
        status: 400,
      };
    }
  }

  const parentCheck = await assertDocumentFolderOwned(userId, input.parentId);
  if (parentCheck.ok === false) {
    return { ok: false, message: parentCheck.message, status: 404 };
  }

  const segment = sanitizePathSegment(nameCheck.name, '');
  if (!segment) {
    return { ok: false, message: 'Folder name is invalid', status: 400 };
  }

  const relativePath = parentCheck.relativePath
    ? `${parentCheck.relativePath}/${segment}`
    : segment;

  const siblingName = {
    name: {
      $regex: `^${nameCheck.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      $options: 'i',
    },
  };
  const siblingParent = parentCheck.folderId
    ? { parentId: parentCheck.folderId }
    : rootParentClause;

  const existing = await db.findOne(
    COLLECTIONS.documentFolders,
    activeFilter(userId, { $and: [siblingName, siblingParent] }),
  );
  if (existing) {
    return {
      ok: false,
      message: 'A folder with this name already exists here',
      status: 409,
    };
  }

  // Materialize the directory on NAS immediately (MkdirAll under documents/).
  try {
    const nasArgs = buildDocumentFolderCreateArgs(userId, relativePath);
    await safeStorageEnsureFolder(nasArgs);
  } catch (err) {
    if (err instanceof StorageError) {
      return { ok: false, message: err.message, status: err.statusCode };
    }
    return {
      ok: false,
      message: 'Could not create the folder on storage. Please try again.',
      status: 502,
    };
  }

  const now = new Date();
  const doc = {
    userId: new ObjectId(userId),
    name: nameCheck.name,
    color,
    parentId: parentCheck.folderId,
    relativePath,
    source: 'mobile',
    deleted: false,
    deleted_at: null,
    createdAt: now,
    updatedAt: now,
  };
  const result = await db.insertOne(COLLECTIONS.documentFolders, doc);
  return {
    ok: true,
    folder: toDocumentFolderResponse({ ...doc, _id: result.insertedId }),
  };
};
