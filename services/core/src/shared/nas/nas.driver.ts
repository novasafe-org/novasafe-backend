import type {
  StorageDriver,
  StorageEnsureFolderInput,
  StorageEnsureFolderResult,
  StorageUploadInput,
  StorageUploadResult,
} from '../storage/storage.types';
import { StorageError, StorageErrorCodes } from '../storage/storage.errors';
import {
  nasCreateFolder,
  nasDeleteFile,
  nasDeleteFolder,
  nasDownloadFile,
  nasRenameFolder,
  nasUploadFile,
} from './nas.client';

/**
 * NAS-Control implementation of the generic StorageDriver.
 */
export const createNasStorageDriver = (): StorageDriver => ({
  name: 'nas',

  async upload(input: StorageUploadInput): Promise<StorageUploadResult> {
    const meta = await nasUploadFile({
      filename: input.filename,
      mimeType: input.mimeType,
      buffer: input.buffer,
      relativePath: input.relativePath,
    });
    if (!meta.id) {
      throw new StorageError(
        'Document storage error. Please try again.',
        502,
        StorageErrorCodes.STORAGE_UPSTREAM_ERROR,
      );
    }
    return {
      storageKey: meta.id,
      mimeType: meta.mime_type ?? input.mimeType ?? null,
      sizeBytes: meta.size,
      originalFilename: meta.original_filename,
    };
  },

  async download(storageKey: string): Promise<Response> {
    return nasDownloadFile(storageKey);
  },

  async delete(storageKey: string): Promise<void> {
    await nasDeleteFile(storageKey);
  },

  async ensureFolder(input: StorageEnsureFolderInput): Promise<StorageEnsureFolderResult> {
    try {
      return await nasCreateFolder(input);
    } catch (err) {
      // Idempotent: directory already on disk is fine.
      if (err instanceof StorageError && err.statusCode === 409) {
        const path = `${input.parentPath.replace(/\/+$/, '')}/${input.name}`;
        return { name: input.name, path };
      }
      throw err;
    }
  },

  async renameFolder(input: { path: string; newName: string }): Promise<{ path: string }> {
    return nasRenameFolder(input);
  },

  async deleteFolder(path: string): Promise<void> {
    try {
      await nasDeleteFolder(path);
    } catch (err) {
      // Missing folder is fine (already gone).
      if (err instanceof StorageError && err.statusCode === 404) return;
      throw err;
    }
  },
});
