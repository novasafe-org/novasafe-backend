import type { Request, Response } from 'express';
import { ObjectId } from '../../../database/object-id';
import { ShareResourceType } from '../../../database/schemas/sharing';
import { AppError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { getNasAccessToken, nasConfig, nasSignDownload } from '../../../shared/nas';
import { StorageErrorCodes } from '../../../shared/storage';
import {
  ACCESS_REVOKED_ERROR,
  findShareAccessForResource,
  hasRevokedShareAccessForResource,
} from '../../sharing/services/sharing.service';
import { assertCanUploadDocument } from '../../subscriptions/services/subscription.service';
import {
  deleteDocument,
  downloadDocument,
  getDocumentById,
  listDocuments,
  updateDocument,
  uploadDocument,
} from '../services/documents.service';

const requireUserId = (req: Request): string | null => req.user?.id || null;
const sendSource = (req: Request) => req.source || req.requestContext?.legacySource;

/** Owner userId for document reads: self, or share sender when recipient has view access. */
const resolveDocumentOwnerForView = async (
  req: Request,
  userId: string,
  documentId: string,
): Promise<
  | { ok: true; ownerUserId: string; sharedPermission?: string }
  | { ok: false; revoked: boolean }
> => {
  const owned = await getDocumentById(userId, documentId);
  if (owned) return { ok: true, ownerUserId: userId };
  const access = await findShareAccessForResource(
    userId,
    req.user?.email || '',
    documentId,
    'view',
    ShareResourceType.Document,
  );
  if (access?.ownerUserId) {
    return {
      ok: true,
      ownerUserId: access.ownerUserId,
      sharedPermission: access.permissionLabel,
    };
  }
  const revoked = await hasRevokedShareAccessForResource(
    userId,
    req.user?.email || '',
    documentId,
    ShareResourceType.Document,
  );
  return { ok: false, revoked };
};

const sendAppError = (res: Response, err: unknown): boolean => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json(err.toJSON());
    return true;
  }
  return false;
};

const rejectInvalidDocumentId = (res: Response, id: string | undefined): boolean => {
  if (id && ObjectId.isValid(id)) return false;
  res.status(400).json({
    success: false,
    code: StorageErrorCodes.DOCUMENT_INVALID_ID,
    message: 'Invalid document id',
  });
  return true;
};

const isGenericMime = (mime?: string | null): boolean => {
  const m = (mime || '').trim().toLowerCase();
  return !m || m === 'application/octet-stream' || m === 'binary/octet-stream';
};

const mimeFromFilename = (filename: string): string | undefined => {
  const ext = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
  switch (ext) {
    case 'pdf':
      return 'application/pdf';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'heic':
      return 'image/heic';
    case 'bmp':
      return 'image/bmp';
    case 'txt':
    case 'log':
      return 'text/plain';
    case 'md':
      return 'text/markdown';
    case 'csv':
      return 'text/csv';
    case 'doc':
      return 'application/msword';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'xls':
      return 'application/vnd.ms-excel';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'zip':
      return 'application/zip';
    default:
      return undefined;
  }
};

const safeFilenameBase = (raw?: string | null): string => {
  const source = (raw || '').trim();
  if (!source) return 'document';
  // Re-encode through Buffer to avoid URI/header failures on malformed UTF-16.
  const repaired = Buffer.from(source, 'utf8')
    .toString('utf8')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return repaired || 'document';
};

const buildSafeAttachmentDisposition = (rawName?: string | null): string => {
  const base = safeFilenameBase(rawName);
  const asciiFallback = base
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '_')
    .slice(0, 120) || 'document';
  const encoded = encodeURIComponent(base);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
};

/** Prefer concrete MIME from body/part; fall back to extension so PDFs are not stored as octet-stream. */
const resolveUploadMimeType = (
  partMime: string | undefined,
  filename: string,
  bodyMime?: string,
): string => {
  if (bodyMime && !isGenericMime(bodyMime)) return bodyMime;
  if (partMime && !isGenericMime(partMime)) return partMime;
  return mimeFromFilename(filename) || partMime || 'application/octet-stream';
};

export const getDocuments = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  try {
    const folderId = typeof req.query.folderId === 'string' ? req.query.folderId : undefined;
    const onlyUnfiled =
      req.query.onlyUnfiled === '1' ||
      req.query.onlyUnfiled === 'true' ||
      req.query.onlyUnfiled === 'yes';
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    const offsetRaw = typeof req.query.offset === 'string' ? Number(req.query.offset) : undefined;
    const data = await listDocuments(userId, {
      folderId,
      onlyUnfiled: !folderId && onlyUnfiled ? true : undefined,
      limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
      offset: Number.isFinite(offsetRaw) ? offsetRaw : undefined,
    });
    const nasBaseUrl = nasConfig.baseUrl || null;
    const nasAccessToken = nasBaseUrl ? await getNasAccessToken() : null;
    res.status(200).json({
      success: true,
      source: sendSource(req),
      data,
      nas: nasBaseUrl
        ? {
            baseUrl: nasBaseUrl,
            accessToken: nasAccessToken,
          }
        : null,
    });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};

export const getDocument = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  if (rejectInvalidDocumentId(res, req.params.id)) return;
  try {
    const resolved = await resolveDocumentOwnerForView(req, userId, req.params.id);
    if (resolved.ok === false) {
      if (resolved.revoked) {
        res.status(403).json({
          success: false,
          code: ACCESS_REVOKED_ERROR.code,
          message: ACCESS_REVOKED_ERROR.message,
        });
        return;
      }
      res.status(404).json({
        success: false,
        code: 'DOCUMENT_NOT_FOUND',
        message: 'Document not found.',
      });
      return;
    }
    const doc = await getDocumentById(resolved.ownerUserId, req.params.id);
    if (!doc) {
      res.status(404).json({
        success: false,
        code: 'DOCUMENT_NOT_FOUND',
        message: 'Document not found.',
      });
      return;
    }
    res.status(200).json({
      success: true,
      source: sendSource(req),
      ...(resolved.sharedPermission
        ? { sharedPermission: resolved.sharedPermission, shared: true }
        : {}),
      data: doc,
    });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};

/** Issue a short-lived NAS URL the browser can fetch. Never returns the NAS JWT. */
export const getDocumentNasGrant = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  if (rejectInvalidDocumentId(res, req.params.id)) return;
  try {
    const resolved = await resolveDocumentOwnerForView(req, userId, req.params.id);
    if (resolved.ok === false) {
      if (resolved.revoked) {
        res.status(403).json({
          success: false,
          code: ACCESS_REVOKED_ERROR.code,
          message: ACCESS_REVOKED_ERROR.message,
        });
        return;
      }
      res.status(404).json({
        success: false,
        code: 'DOCUMENT_NOT_FOUND',
        message: 'Document not found.',
      });
      return;
    }
    const doc = await getDocumentById(resolved.ownerUserId, req.params.id);
    if (!doc?.storageKey) {
      res.status(404).json({
        success: false,
        code: 'DOCUMENT_NOT_FOUND',
        message: 'Document not found.',
      });
      return;
    }
    if (!nasConfig.enabled) {
      res.status(503).json({
        success: false,
        code: StorageErrorCodes.STORAGE_MISCONFIGURED,
        message: 'Document storage is not available right now.',
      });
      return;
    }
    const grant = await nasSignDownload(doc.storageKey, { inline: true, ttlSeconds: 90 });
    res.status(200).json({
      success: true,
      source: sendSource(req),
      data: {
        url: grant.url,
        expiresAt: grant.expiresAt,
        expiresIn: grant.expiresIn,
      },
    });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};

export const uploadDocumentHandler = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }

  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file?.buffer?.length) {
    res.status(400).json({
      success: false,
      code: StorageErrorCodes.DOCUMENT_INVALID_UPLOAD,
      message: 'Invalid file upload. Check the file and try again.',
    });
    return;
  }

  const allowed = await assertCanUploadDocument(userId);
  if (!allowed.ok && 'message' in allowed) {
    res.status(403).json({
      success: false,
      code: ('code' in allowed && allowed.code) || 'NOVASAFE_SUBSCRIPTION_REQUIRED',
      message: allowed.message,
      subscription: allowed.state,
    });
    return;
  }

  try {
    const title =
      typeof req.body?.title === 'string' && req.body.title.trim()
        ? req.body.title.trim()
        : undefined;
    const folderId =
      typeof req.body?.folderId === 'string' && req.body.folderId.trim()
        ? req.body.folderId.trim()
        : null;

    const filename = file.originalname || 'upload.bin';
    const bodyMime =
      typeof req.body?.mimeType === 'string' && req.body.mimeType.trim()
        ? req.body.mimeType.trim()
        : undefined;
    const mimeType = resolveUploadMimeType(file.mimetype, filename, bodyMime);

    const data = await uploadDocument(userId, {
      title,
      filename,
      mimeType,
      buffer: file.buffer,
      folderId,
    });
    res.status(201).json({ success: true, source: sendSource(req), data });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};

export const updateDocumentHandler = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  if (rejectInvalidDocumentId(res, req.params.id)) return;
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
    const folderId =
      req.body?.folderId === null
        ? null
        : typeof req.body?.folderId === 'string'
          ? req.body.folderId
          : undefined;

    const data = await updateDocument(userId, req.params.id, { title, folderId });
    res.status(200).json({ success: true, source: sendSource(req), data });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};

export const downloadDocumentHandler = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  if (rejectInvalidDocumentId(res, req.params.id)) return;
  try {
    logger.info('Document download request received', {
      docId: req.params.id,
      userId,
      source: sendSource(req),
    });
    const resolved = await resolveDocumentOwnerForView(req, userId, req.params.id);
    if (resolved.ok === false) {
      if (resolved.revoked) {
        res.status(403).json({
          success: false,
          code: ACCESS_REVOKED_ERROR.code,
          message: ACCESS_REVOKED_ERROR.message,
        });
        return;
      }
      res.status(404).json({
        success: false,
        code: 'DOCUMENT_NOT_FOUND',
        message: 'Document not found.',
      });
      return;
    }
    const { doc, upstream } = await downloadDocument(resolved.ownerUserId, req.params.id);
    logger.info('Document metadata resolved for download', {
      docId: req.params.id,
      ownerUserId: resolved.ownerUserId,
      storageKey: doc.storageKey,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      sharedPermission: resolved.ok ? (resolved.sharedPermission || null) : null,
    });
    logger.info('Upstream NAS download response received', {
      docId: req.params.id,
      upstreamStatus: upstream.status,
      upstreamType: upstream.headers.get('content-type'),
      upstreamLength: upstream.headers.get('content-length'),
      upstreamDisposition: upstream.headers.get('content-disposition'),
      upstreamRange: upstream.headers.get('content-range'),
    });
    const contentType =
      upstream.headers.get('content-type') || doc.mimeType || 'application/octet-stream';
    const upstreamDisposition = upstream.headers.get('content-disposition');
    const fallbackDisposition = buildSafeAttachmentDisposition(doc.title || undefined);
    let buf: Buffer;
    try {
      buf = Buffer.from(await upstream.arrayBuffer());
    } catch (readErr) {
      logger.error('Failed to read upstream download body', {
        docId: req.params.id,
        storageKey: doc.storageKey,
        err: readErr instanceof Error ? readErr.message : String(readErr),
        stack: readErr instanceof Error ? readErr.stack : undefined,
      });
      throw new AppError(
        'Document storage stream failed before completion.',
        502,
        StorageErrorCodes.STORAGE_UPSTREAM_ERROR,
      );
    }
    if (!buf.length) {
      logger.error('Upstream returned empty body for document download', {
        docId: req.params.id,
        storageKey: doc.storageKey,
        upstreamStatus: upstream.status,
      });
      throw new AppError(
        'Document storage returned an empty response body.',
        502,
        StorageErrorCodes.STORAGE_UPSTREAM_ERROR,
      );
    }
    const upstreamMime = (contentType || '').toLowerCase();
    const asciiHead = buf.subarray(0, 64).toString('utf8').trim().toLowerCase();
    const magic = buf.subarray(0, 4);
    const looksLikeKnownFile =
      magic.toString('ascii').startsWith('%PDF') ||
      (magic[0] === 0x89 && magic[1] === 0x50 && magic[2] === 0x4e && magic[3] === 0x47) ||
      (magic[0] === 0xff && magic[1] === 0xd8 && magic[2] === 0xff) ||
      magic.toString('ascii').startsWith('GIF8') ||
      magic.toString('ascii').startsWith('RIFF') ||
      (magic[0] === 0x50 && magic[1] === 0x4b) ||
      (magic[0] === 0x42 && magic[1] === 0x4d);
    const looksLikeStorageError =
      !looksLikeKnownFile &&
      (upstreamMime.includes('application/json') ||
        upstreamMime.includes('text/html') ||
        asciiHead.startsWith('<!doctype html') ||
        asciiHead.startsWith('<html') ||
        (asciiHead.startsWith('{') &&
          /"success"\s*:\s*false/.test(buf.subarray(0, 400).toString('utf8'))));
    if (looksLikeStorageError) {
      logger.error('Upstream returned a non-file body for document download', {
        docId: req.params.id,
        storageKey: doc.storageKey,
        upstreamStatus: upstream.status,
        contentType,
        bytesRead: buf.length,
      });
      throw new AppError(
        'Could not download the document. Please try again.',
        502,
        StorageErrorCodes.STORAGE_UPSTREAM_ERROR,
      );
    }
    logger.info('Upstream download body read complete', {
      docId: req.params.id,
      storageKey: doc.storageKey,
      bytesRead: buf.length,
      expectedBytes: upstream.headers.get('content-length'),
      pdfMagic: buf.subarray(0, 4).toString('ascii'),
    });

    res.status(upstream.status === 206 ? 206 : 200);
    res.setHeader('Content-Type', contentType);
    try {
      res.setHeader('Content-Disposition', upstreamDisposition || fallbackDisposition);
    } catch (headerErr) {
      logger.warn('Invalid upstream content-disposition; falling back', {
        docId: req.params.id,
        header: upstreamDisposition,
        err: headerErr instanceof Error ? headerErr.message : String(headerErr),
      });
      res.setHeader('Content-Disposition', fallbackDisposition);
    }
    res.setHeader('Content-Length', String(buf.length));
    const range = upstream.headers.get('content-range');
    if (range) res.setHeader('Content-Range', range);
    res.send(buf);
  } catch (err) {
    if (sendAppError(res, err)) return;
    logger.error('Unhandled document download error', {
      docId: req.params.id,
      err: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    res.status(502).json({
      success: false,
      code: StorageErrorCodes.STORAGE_UPSTREAM_ERROR,
      message: 'Could not download the document. Please try again.',
    });
  }
};

export const deleteDocumentHandler = async (req: Request, res: Response): Promise<void> => {
  const userId = requireUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  if (rejectInvalidDocumentId(res, req.params.id)) return;
  try {
    await deleteDocument(userId, req.params.id);
    res.status(200).json({ success: true, source: sendSource(req), message: 'Document deleted' });
  } catch (err) {
    if (sendAppError(res, err)) return;
    throw err;
  }
};
