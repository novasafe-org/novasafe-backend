import { Router } from 'express';
import { asyncHandler } from '../../../middleware/async-handler';
import { authRateLimiter } from '../../../middleware/rate-limit.middleware';
import {
  appleOAuth,
  appleResendOtp,
  appleVerifyOtp,
  completeOAuthWelcome,
  googleOAuth,
  googleResendOtp,
  googleVerifyOtp,
  linkGoogleOAuth,
  login,
  logout,
  pairExtension,
  createExtensionPairingHandoff,
  redeemExtensionPairing,
  startWebQrLogin,
  pollWebQrLogin,
  startWebAppCodeLogin,
  verifyWebAppCodeLogin,
  refreshSession,
  silentResumeDevice,
  requestSessionStepUpOtp,
  verifySessionStepUpOtp,
  requestPasswordReset,
  verifyPasswordResetOtp,
  confirmPasswordReset,
  validateSession,
  verifyTwoFactor,
} from '../controllers/auth.controller';
import {
  authMiddleware,
  oauthPendingAuthMiddleware,
  sessionOrPendingAuthMiddleware,
} from '../middleware/auth.middleware';

/** Shared auth routes (mounted on `/api/v1/auth` and `/mobile/auth`). No refresh/step-up here. */
export const createAuthRoutes = (): Router => {
  const router = Router();

  router.post('/login', authRateLimiter, asyncHandler(login));
  router.post('/oauth/google', authRateLimiter, asyncHandler(googleOAuth));
  router.post('/oauth/apple', authRateLimiter, asyncHandler(appleOAuth));
  router.post('/oauth/google/complete-welcome', authMiddleware, asyncHandler(completeOAuthWelcome));
  router.post('/oauth/google/verify-otp', oauthPendingAuthMiddleware, authRateLimiter, asyncHandler(googleVerifyOtp));
  router.post('/oauth/google/resend-otp', oauthPendingAuthMiddleware, authRateLimiter, asyncHandler(googleResendOtp));
  router.post('/oauth/google/link', authMiddleware, authRateLimiter, asyncHandler(linkGoogleOAuth));
  router.post('/oauth/apple/verify-otp', oauthPendingAuthMiddleware, authRateLimiter, asyncHandler(appleVerifyOtp));
  router.post('/oauth/apple/resend-otp', oauthPendingAuthMiddleware, authRateLimiter, asyncHandler(appleResendOtp));
  router.post('/2fa/verify', authRateLimiter, asyncHandler(verifyTwoFactor));
  router.post('/logout', sessionOrPendingAuthMiddleware, asyncHandler(logout));
  router.post('/extension/pair', authMiddleware, asyncHandler(pairExtension));
  router.post('/extension/pairing-handoff', authMiddleware, asyncHandler(createExtensionPairingHandoff));
  router.post('/extension/redeem-pairing', authRateLimiter, asyncHandler(redeemExtensionPairing));
  router.post('/web-login/qr/start', authRateLimiter, asyncHandler(startWebQrLogin));
  // Status poll is passive waiting (≈every 2s). Do NOT use authRateLimiter —
  // that shared 10/15min budget is for real auth attempts (start/verify/login).
  router.get('/web-login/qr/:id/status', asyncHandler(pollWebQrLogin));
  router.post('/web-login/app-code/start', authRateLimiter, asyncHandler(startWebAppCodeLogin));
  router.post('/web-login/app-code/verify', authRateLimiter, asyncHandler(verifyWebAppCodeLogin));
  router.post('/password-reset/request', authRateLimiter, asyncHandler(requestPasswordReset));
  router.post('/password-reset/verify-otp', authRateLimiter, asyncHandler(verifyPasswordResetOtp));
  router.post('/password-reset/confirm', authRateLimiter, asyncHandler(confirmPasswordReset));
  router.get('/validate-session', sessionOrPendingAuthMiddleware, asyncHandler(validateSession));

  return router;
};

/**
 * Mobile-app-only session continuity (refresh + biometric/OTP step-up).
 * Mount exclusively under `/mobile/auth` — never on `/api/v1/auth`.
 */
export const createMobileSessionRoutes = (): Router => {
  const router = Router();
  router.post('/refresh', authRateLimiter, asyncHandler(refreshSession));
  router.post('/device/silent-resume', authRateLimiter, asyncHandler(silentResumeDevice));
  router.post('/session/step-up/request-otp', authRateLimiter, asyncHandler(requestSessionStepUpOtp));
  router.post('/session/step-up/verify-otp', authRateLimiter, asyncHandler(verifySessionStepUpOtp));
  return router;
};
