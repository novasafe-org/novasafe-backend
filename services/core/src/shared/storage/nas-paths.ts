/**
 * Canonical NAS folder layout for NovaSafe object storage.
 *
 * ```
 * novasafe/
 *   <userId>/
 *     documents/
 *       [<folderSeg>/...]
 *         <timestamp>-<filename>
 *     items attachments/
 *       <itemId>/
 *         <timestamp>-<filename>
 * ```
 */

export const NAS_ROOT = 'novasafe';
export const NAS_DOCUMENTS_DIR = 'documents';
/** Folder name is intentional (space) — matches product NAS layout. */
export const NAS_ITEM_ATTACHMENTS_DIR = 'items attachments';

/** Strip path traversal / separators from a single path segment. */
/**
 * Align with NAS-Control `sanitizePathSegment` (safeName + trim dots) so mkdir
 * and later uploads land in the same directory.
 */
export const sanitizePathSegment = (value: string, fallback = 'unknown'): string => {
  const cleaned = String(value || '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\./g, '_')
    .replace(/[^a-zA-Z0-9._\-\s]+/g, '_')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  return cleaned || fallback;
};

export const sanitizeFilename = (filename: string): string => {
  const cleaned = String(filename || '')
    .replace(/[\\/]+/g, '_')
    .trim();
  return cleaned || 'upload.bin';
};

const stampedName = (filename: string): string =>
  `${Date.now()}-${sanitizeFilename(filename)}`;

/**
 * Sanitize a folder-relative path under `documents/` (slash-joined segments).
 * Empty / null → '' (documents root).
 */
export const sanitizeDocumentsRelativePath = (relativePath?: string | null): string => {
  const raw = String(relativePath || '').trim();
  if (!raw) return '';
  return raw
    .split(/[\\/]+/)
    .map((seg) => sanitizePathSegment(seg, ''))
    .filter(Boolean)
    .join('/');
};

/**
 * `novasafe/<userId>/documents/[<folderPath>/]<timestamp>-<filename>`
 * Omit folderRelativePath (or pass '') for documents root.
 */
export const buildDocumentRelativePath = (
  userId: string,
  filename: string,
  folderRelativePath?: string | null,
): string => {
  const user = sanitizePathSegment(userId);
  const folder = sanitizeDocumentsRelativePath(folderRelativePath);
  const base = `${NAS_ROOT}/${user}/${NAS_DOCUMENTS_DIR}`;
  return folder
    ? `${base}/${folder}/${stampedName(filename)}`
    : `${base}/${stampedName(filename)}`;
};

/** `novasafe/<userId>/items attachments/<itemId>/<timestamp>-<filename>` */
export const buildItemAttachmentRelativePath = (
  userId: string,
  itemId: string,
  filename: string,
): string => {
  const user = sanitizePathSegment(userId);
  const item = sanitizePathSegment(itemId);
  return `${NAS_ROOT}/${user}/${NAS_ITEM_ATTACHMENTS_DIR}/${item}/${stampedName(filename)}`;
};

/** Absolute directory under documents: `novasafe/<userId>/documents[/<folderPath>]`. */
export const buildDocumentsDirectoryPath = (
  userId: string,
  folderRelativePath?: string | null,
): string => {
  const user = sanitizePathSegment(userId);
  const folder = sanitizeDocumentsRelativePath(folderRelativePath);
  const base = `${NAS_ROOT}/${user}/${NAS_DOCUMENTS_DIR}`;
  return folder ? `${base}/${folder}` : base;
};

/**
 * Split a documents-folder `relativePath` into NAS-Control CreateFolder args:
 * `POST /files/folders` with `{ parent_path, name }`.
 */
export const buildDocumentFolderCreateArgs = (
  userId: string,
  folderRelativePath: string,
): { parentPath: string; name: string } => {
  const folder = sanitizeDocumentsRelativePath(folderRelativePath);
  if (!folder) {
    throw new Error('folderRelativePath is required to create a documents folder');
  }
  const parts = folder.split('/');
  const name = parts[parts.length - 1]!;
  const parentSegments = parts.slice(0, -1);
  const user = sanitizePathSegment(userId);
  const documentsRoot = `${NAS_ROOT}/${user}/${NAS_DOCUMENTS_DIR}`;
  const parentPath = parentSegments.length
    ? `${documentsRoot}/${parentSegments.join('/')}`
    : documentsRoot;
  return { parentPath, name };
};
