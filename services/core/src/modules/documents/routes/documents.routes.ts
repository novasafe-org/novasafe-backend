import { Router } from 'express';
import multer from 'multer';
import { authMiddleware } from '../../auth';
import {
  deleteDocumentHandler,
  downloadDocumentHandler,
  getDocument,
  getDocuments,
  updateDocumentHandler,
  uploadDocumentHandler,
} from '../controllers/documents.controller';
import {
  createDocumentFolderHandler,
  listDocumentFoldersHandler,
} from '../controllers/document-folders.controller';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Number(process.env.NAS_MAX_UPLOAD_BYTES || 10 * 1024 * 1024),
  },
});

export const createDocumentsRoutes = (): Router => {
  const router = Router();

  router.get('/', authMiddleware, getDocuments);
  // Folder routes before /:id so "folders" is not treated as a document id.
  router.get('/folders', authMiddleware, listDocumentFoldersHandler);
  router.post('/folders', authMiddleware, createDocumentFolderHandler);
  router.post('/upload', authMiddleware, upload.single('file'), uploadDocumentHandler);
  router.get('/:id', authMiddleware, getDocument);
  router.get('/:id/download', authMiddleware, downloadDocumentHandler);
  router.put('/:id', authMiddleware, updateDocumentHandler);
  router.patch('/:id', authMiddleware, updateDocumentHandler);
  router.delete('/:id', authMiddleware, deleteDocumentHandler);

  return router;
};
