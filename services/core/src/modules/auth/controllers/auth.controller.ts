import type { Request, Response } from 'express';
import { getSignInService } from '../services/sign-in.service';
import { getSessionService } from '../services/session.service';
import { getOAuthGoogleService } from '../services/oauth-google.service';
import { getOAuthAppleService } from '../services/oauth-apple.service';
import { getExtensionPairService } from '../services/extension-pair.service';
import { getExtensionPairingHandoffService } from '../services/extension-pairing-handoff.service';
import { getPasswordResetService } from '../services/password-reset.service';
import { getTokenRefreshService } from '../services/token-refresh.service';
import { getSessionStepUpService } from '../services/session-step-up.service';
import { getWebLoginService } from '../services/web-login.service';

const send = (res: Response, result: { status: number; body: unknown }) => {
  res.status(result.status).json(result.body);
};

export const login = async (req: Request, res: Response): Promise<void> => {
  const { email, password } = req.body || {};
  send(res, await getSignInService().login(req, email, password));
};

export const verifyTwoFactor = async (req: Request, res: Response): Promise<void> => {
  const { email, code } = req.body || {};
  send(res, await getSignInService().verifyTwoFactor(req, email, code));
};

export const validateSession = async (req: Request, res: Response): Promise<void> => {
  if (!req.user?.id) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  send(
    res,
    await getSessionService().validateSession(
      req,
      req.user.id,
      Boolean(req.oauthOtpPending),
      req.oauthOtpProvider,
    ),
  );
};

export const logout = async (req: Request, res: Response): Promise<void> => {
  send(res, await getSessionService().logout(req, Boolean(req.oauthOtpPending), req.tokenId));
};

export const refreshSession = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getTokenRefreshService().refresh(req, {
      refreshToken: String(req.body?.refreshToken || ''),
      stepUpMethod:
        req.body?.stepUpMethod === 'biometric' || req.body?.stepUpMethod === 'otp'
          ? req.body.stepUpMethod
          : null,
      restoredFromBackup: Boolean(req.body?.restoredFromBackup),
      biometricFailed: Boolean(req.body?.biometricFailed),
    }),
  );
};

/** Silent resume after reinstall — trust token + hardware fingerprint (no allow-login UI). */
export const silentResumeDevice = async (req: Request, res: Response): Promise<void> => {
  const { getDeviceSilentResumeService } = await import('../services/device-silent-resume.service');
  const result = await getDeviceSilentResumeService().resume(req);
  res.status(result.status).json(result.body);
};

export const requestSessionStepUpOtp = async (req: Request, res: Response): Promise<void> => {
  send(res, await getSessionStepUpService().requestOtp(req, String(req.body?.refreshToken || '')));
};

export const verifySessionStepUpOtp = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getSessionStepUpService().verifyOtp(
      req,
      String(req.body?.refreshToken || ''),
      String(req.body?.otp || ''),
    ),
  );
};

export const googleOAuth = async (req: Request, res: Response): Promise<void> => {
  const flowRaw = String(req.body?.flow || 'register').trim().toLowerCase();
  const flow = flowRaw === 'login' ? 'login' : 'register';
  send(
    res,
    await getOAuthGoogleService().signIn(req, String(req.body?.idToken || '').trim(), flow),
  );
};

export const googleVerifyOtp = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getOAuthGoogleService().verifyOtp(
      req,
      req.user?.id || '',
      String(req.body?.otp || '').trim(),
      req.oauthOtpProvider || 'google',
    ),
  );
};

export const googleResendOtp = async (req: Request, res: Response): Promise<void> => {
  if (!req.user?.email) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }
  send(
    res,
    await getOAuthGoogleService().resendOtp(req, req.user.email, req.oauthOtpProvider || 'google'),
  );
};

export const linkGoogleOAuth = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getOAuthGoogleService().linkGoogle(
      req,
      String(req.body?.idToken || '').trim(),
      req.user?.id || '',
    ),
  );
};

export const completeOAuthWelcome = async (req: Request, res: Response): Promise<void> => {
  const result = await getSessionService().completeOAuthWelcome(req.user?.id || '');
  res.status(result.status).json({ ...result.body, source: req.source });
};

export const appleOAuth = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getOAuthAppleService().signIn(
      req,
      String(req.body?.identityToken || '').trim(),
      typeof req.body?.nonce === 'string' ? req.body.nonce.trim() : '',
      typeof req.body?.givenName === 'string' ? req.body.givenName.trim() : undefined,
      typeof req.body?.familyName === 'string' ? req.body.familyName.trim() : undefined,
    ),
  );
};

export const appleVerifyOtp = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getOAuthAppleService().verifyOtp(
      req,
      req.user?.id || '',
      String(req.body?.otp || '').trim(),
      req.oauthOtpProvider || 'google',
    ),
  );
};

export const appleResendOtp = async (req: Request, res: Response): Promise<void> => {
  if (!req.user?.email) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }
  send(
    res,
    await getOAuthAppleService().resendOtp(req, req.user.email, req.oauthOtpProvider || 'google'),
  );
};

export const pairExtension = async (req: Request, res: Response): Promise<void> => {
  if (!req.user?.id) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  send(res, await getExtensionPairService().pair(req, req.user.id));
};

export const createExtensionPairingHandoff = async (req: Request, res: Response): Promise<void> => {
  if (!req.user?.id) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const { installationId, state } = req.body || {};
  send(
    res,
    await getExtensionPairingHandoffService().createHandoff(
      req,
      req.user.id,
      String(installationId || ''),
      String(state || ''),
    ),
  );
};

export const redeemExtensionPairing = async (req: Request, res: Response): Promise<void> => {
  const { pairingCode, installationId, state } = req.body || {};
  send(
    res,
    await getExtensionPairingHandoffService().redeemHandoff(
      req,
      String(pairingCode || ''),
      String(installationId || ''),
      String(state || ''),
    ),
  );
};

export const startWebQrLogin = async (req: Request, res: Response): Promise<void> => {
  send(res, await getWebLoginService().startQr(req));
};

export const pollWebQrLogin = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getWebLoginService().pollQr(
      String(req.params.id || req.query.challengeId || ''),
      String(req.query.secret || req.body?.secret || ''),
    ),
  );
};

export const startWebAppCodeLogin = async (req: Request, res: Response): Promise<void> => {
  send(res, await getWebLoginService().startAppCode(req, String(req.body?.email || '')));
};

export const verifyWebAppCodeLogin = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getWebLoginService().verifyAppCode(
      req,
      String(req.body?.challengeId || ''),
      String(req.body?.secret || ''),
      String(req.body?.code || ''),
    ),
  );
};

export const requestPasswordReset = async (req: Request, res: Response): Promise<void> => {
  send(res, await getPasswordResetService().requestReset(req, String(req.body?.email || '')));
};

export const verifyPasswordResetOtp = async (req: Request, res: Response): Promise<void> => {
  send(
    res,
    await getPasswordResetService().verifyOtp(
      req,
      String(req.body?.email || ''),
      String(req.body?.otp || ''),
    ),
  );
};

export const confirmPasswordReset = async (req: Request, res: Response): Promise<void> => {
  const body = req.body || {};
  send(
    res,
    await getPasswordResetService().confirmReset(
      req,
      String(body.email || ''),
      String(body.newPassword || ''),
      body.otp ? String(body.otp) : undefined,
      body.resetProofToken ? String(body.resetProofToken) : undefined,
    ),
  );
};
