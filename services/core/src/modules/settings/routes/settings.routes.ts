import { Router } from 'express';
import { authAllowRevokedSessionMiddleware, authMiddleware } from '../../auth';
import { asyncHandler } from '../../../middleware/async-handler';
import { createRateLimiter } from '../../../middleware/rate-limit.middleware';
import { requireEntitlement } from '../../vault/middleware/entitlement.middleware';
import {
  changeMasterPassword,
  createExport,
  deleteAccount,
  deleteExportHistoryItem,
  downloadExportById,
  downloadImportSampleCsv,
  getAccountDeletionSummary,
  getExportHistory,
  getSessions,
  getSettings,
  getSyncSettings,
  getTwoFactorStatus,
  importCsvData,
  previewImportCsvData,
  revokeAllOtherSessions,
  revokeSession,
  setLoginPassword,
  updateSyncSettings,
  updateTwoFactorStatus,
  verifyMasterPassword,
} from '../controllers/settings.controller';
import {
  claimWebQrLogin,
  getDeviceLoginAlertStatus,
  getDeviceLoginAlerts,
  getDevices,
  listWebAppCodeChallenges,
  postDeviceLoginConsent,
  publishWebAppCode,
  registerPushToken,
  removeDevice,
  removeOtherDevices,
  requestDeviceLoginOtp,
  revokeOtherSessions,
  updateSingleDeviceLogin,
  verifyDeviceLoginOtp,
} from '../controllers/devices.controller';

const exportImportRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyFn: (req) => `export-import:${req.user?.id || req.ip || 'anon'}`,
  message: 'Too many export/import requests. Try again later.',
});

export const createSettingsRoutes = (): Router => {
  const router = Router();

  router.get('/', authMiddleware, getSettings);
  router.get('/sync', authMiddleware, getSyncSettings);
  router.post('/sync', authMiddleware, updateSyncSettings);
  router.post('/change-master-password', authMiddleware, changeMasterPassword);
  router.post('/verify-master-password', authMiddleware, asyncHandler(verifyMasterPassword));
  router.post('/set-login-password', authMiddleware, setLoginPassword);
  router.get('/2fa/status', authMiddleware, getTwoFactorStatus);
  router.post('/2fa/toggle', authMiddleware, updateTwoFactorStatus);
  router.get('/sessions', authMiddleware, asyncHandler(getSessions));
  router.post('/sessions/:id/revoke', authMiddleware, asyncHandler(revokeSession));
  router.post('/sessions/revoke-others', authMiddleware, asyncHandler(revokeAllOtherSessions));

  // Device management (mobile Devices screens) — asyncHandler so rejections hit error middleware.
  router.get('/devices', authMiddleware, asyncHandler(getDevices));
  router.post('/devices/single-device-login', authMiddleware, asyncHandler(updateSingleDeviceLogin));
  router.post('/devices/push-token', authMiddleware, asyncHandler(registerPushToken));
  router.get('/devices/alerts', authMiddleware, asyncHandler(getDeviceLoginAlerts));
  // Allow revoked sessions so device B can learn “rejected” after Not me.
  router.get(
    '/devices/alerts/:id/status',
    authAllowRevokedSessionMiddleware,
    asyncHandler(getDeviceLoginAlertStatus),
  );
  router.post('/devices/alerts/:id/consent', authMiddleware, asyncHandler(postDeviceLoginConsent));
  router.post(
    '/devices/alerts/:id/request-otp',
    authMiddleware,
    asyncHandler(requestDeviceLoginOtp),
  );
  router.post(
    '/devices/alerts/:id/verify-otp',
    authMiddleware,
    asyncHandler(verifyDeviceLoginOtp),
  );
  router.post('/devices/login-consent', authMiddleware, asyncHandler(postDeviceLoginConsent));
  router.post('/devices/web-login/qr/claim', authMiddleware, asyncHandler(claimWebQrLogin));
  router.get('/devices/web-login/app-code', authMiddleware, asyncHandler(listWebAppCodeChallenges));
  router.post('/devices/web-login/app-code/publish', authMiddleware, asyncHandler(publishWebAppCode));
  router.post('/devices/revoke-other-sessions', authMiddleware, asyncHandler(revokeOtherSessions));
  router.post('/devices/remove-other-devices', authMiddleware, asyncHandler(removeOtherDevices));
  router.delete('/devices/:id', authMiddleware, asyncHandler(removeDevice));

  // Export / import (Pro) — re-auth enforced in controllers; rate-limited.
  router.post(
    '/export',
    authMiddleware,
    requireEntitlement('canUseCSVImportExport'),
    exportImportRateLimiter,
    asyncHandler(createExport),
  );
  router.get('/export/history', authMiddleware, asyncHandler(getExportHistory));
  router.get('/export/:id/download', authMiddleware, asyncHandler(downloadExportById));
  router.delete('/export/history/:id', authMiddleware, asyncHandler(deleteExportHistoryItem));
  router.get(
    '/import/csv/sample',
    authMiddleware,
    requireEntitlement('canUseCSVImportExport'),
    asyncHandler(downloadImportSampleCsv),
  );
  router.post(
    '/import/csv/preview',
    authMiddleware,
    requireEntitlement('canUseCSVImportExport'),
    exportImportRateLimiter,
    asyncHandler(previewImportCsvData),
  );
  router.post(
    '/import/csv',
    authMiddleware,
    requireEntitlement('canUseCSVImportExport'),
    exportImportRateLimiter,
    asyncHandler(importCsvData),
  );

  router.get('/account-summary', authMiddleware, getAccountDeletionSummary);
  router.post('/delete-account', authMiddleware, deleteAccount);

  return router;
};
