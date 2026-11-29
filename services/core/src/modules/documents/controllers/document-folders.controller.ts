import type { Request, Response } from 'express';
import {
  createDocumentFolder,
  deleteDocumentFolder,
  listDocumentFolders,
  renameDocumentFolder,
} from '../services/document-folders.service';
import { StorageError } from '../../../shared/storage';
import { AppError } from '../../../shared/errors';

const requireUserId = (req: Request): string | null => req.user?.id || null;
const sendSource = (req: Request) => req.source || req.requestContext?.legacySource;

const sendAppError = (res: Response, err: unknown): boolean => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json(err.toJSON());
    return true;
  }
  if (err instanceof StorageError) {
    res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
    });
    return true;
  }
  return false;
};

/** GET /documents/folders?parentId= — list children at path (omit = root). */
export const listDocumentFoldersHandler = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  try {
    const all =
      req.query.all === '1' || req.query.all === 'true' || req.query.all === 'yes';
    const parentId =
      typeof req.query.parentId === 'string' && req.query.parentId.trim()
        ? req.query.parentId.trim()
        : null;
    const data = await listDocumentFolders(userId, all ? { all: true } : { parentId });
    res.status(200).json({ success: true, source: sendSource(req), data });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};

/** POST /documents/folders — create nested folder under documents/. */
export const createDocumentFolderHandler = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    const color =
      req.body?.color === null || req.body?.color === undefined
        ? undefined
        : typeof req.body.color === 'string'
          ? req.body.color
          : undefined;
    const parentId =
      req.body?.parentId === null || req.body?.parentId === undefined || req.body?.parentId === ''
        ? null
        : typeof req.body.parentId === 'string'
          ? req.body.parentId
          : null;

    const result = await createDocumentFolder(userId, { name, color, parentId });
    if (result.ok === false) {
      res.status(result.status || 400).json({
        success: false,
        message: result.message,
      });
      return;
    }
    res.status(201).json({ success: true, source: sendSource(req), data: result.folder });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};

/** PATCH /documents/folders/:id — rename folder (updates NAS path + descendants). */
export const renameDocumentFolderHandler = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    const result = await renameDocumentFolder(userId, req.params.id, { name });
    if (result.ok === false) {
      res.status(result.status || 400).json({
        success: false,
        message: result.message,
      });
      return;
    }
    res.status(200).json({ success: true, source: sendSource(req), data: result.folder });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};

/** DELETE /documents/folders/:id — soft-delete folder tree + files + NAS directory. */
export const deleteDocumentFolderHandler = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  try {
    const result = await deleteDocumentFolder(userId, req.params.id);
    if (result.ok === false) {
      res.status(result.status || 400).json({
        success: false,
        message: result.message,
      });
      return;
    }
    res.status(200).json({ success: true, source: sendSource(req), data: { deleted: true } });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};
