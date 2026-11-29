export type {
  StorageDriver,
  StorageUploadInput,
  StorageUploadResult,
  StorageEnsureFolderInput,
  StorageEnsureFolderResult,
} from './storage.types';
export {
  StorageError,
  StorageErrorCodes,
  type StorageErrorCode,
} from './storage.errors';
export { getStorage } from './storage.factory';
export {
  safeStorageUpload,
  safeStorageDownload,
  safeStorageDeleteBestEffort,
  safeStorageEnsureFolder,
  safeStorageRenameFolder,
  safeStorageDeleteFolderBestEffort,
  toStorageError,
} from './storage-safe';
export {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_SIZE_LABEL,
  MAX_ATTACHMENTS_PER_ITEM,
  validateUploadPayload,
  type UploadGuardKind,
} from './upload-guards';
export {
  NAS_ROOT,
  NAS_DOCUMENTS_DIR,
  NAS_ITEM_ATTACHMENTS_DIR,
  sanitizePathSegment,
  sanitizeFilename,
  sanitizeDocumentsRelativePath,
  buildDocumentRelativePath,
  buildItemAttachmentRelativePath,
  buildDocumentsDirectoryPath,
  buildDocumentFolderCreateArgs,
} from './nas-paths';
