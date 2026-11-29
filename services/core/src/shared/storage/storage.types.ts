/**
 * Backend-agnostic object storage contract.
 * Implementations: NAS driver today; S3/MinIO later.
 */

export type StorageUploadInput = {
  filename: string;
  mimeType?: string;
  buffer: Buffer;
  /** Optional relative path hint for drivers that support folders. */
  relativePath?: string;
};

export type StorageUploadResult = {
  /** Opaque key persisted as documents.storageKey */
  storageKey: string;
  mimeType?: string | null;
  sizeBytes?: number;
  originalFilename?: string;
};

export type StorageEnsureFolderInput = {
  /** Parent directory relative to storage root (e.g. `novasafe/<userId>/documents`). */
  parentPath: string;
  /** Single path segment for the new folder. */
  name: string;
};

export type StorageEnsureFolderResult = {
  name: string;
  /** Full relative path created under storage root. */
  path: string;
};

export interface StorageDriver {
  readonly name: string;
  upload(input: StorageUploadInput): Promise<StorageUploadResult>;
  download(storageKey: string): Promise<Response>;
  delete(storageKey: string): Promise<void>;
  /** Create a directory on the backing store (idempotent if already present). */
  ensureFolder(input: StorageEnsureFolderInput): Promise<StorageEnsureFolderResult>;
  renameFolder(input: { path: string; newName: string }): Promise<{ path: string }>;
  deleteFolder(path: string): Promise<void>;
};
