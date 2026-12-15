import { Request, Response } from 'express';
import { getRequestContext } from '../../../shared/request-context';
import {
  getLoginAlertStatus,
  listDeviceSessions,
  listPendingLoginAlerts,
  registerDevicePushToken,
  removeAllDevicesExceptCurrent,
  removeDeviceSession,
  resolveLoginAlert,
  revokeAllSessionsExceptCurrent,
  setSingleDeviceLogin,
} from '../services/device-sessions.service';
import { getSubscriptionStateForUser } from '../../subscriptions/services/subscription.service';

const deviceKeyFromReq = (req: Request): string | null => {
  const ctx = getRequestContext();
  const raw =
    ctx?.snapshot.deviceId ||
    req.headers['x-device-id'] ||
    req.body?.deviceId ||
    null;
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 128);
  if (Array.isArray(raw) && raw[0]) return String(raw[0]).trim().slice(0, 128);
  return null;
};

const userIdFromReq = (req: Request): string | null => {
  const id = req.user?.id;
  return id ? String(id) : null;
};

export const getDevices = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const ctx = getRequestContext();
  const data = await listDeviceSessions({
    userId,
    currentTokenId: req.tokenId || null,
    currentDeviceId: ctx?.snapshot.deviceId || (req.headers['x-device-id'] as string) || null,
  });
  res.status(200).json({ success: true, source: req.source, ...data });
};

export const updateSingleDeviceLogin = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const state = await getSubscriptionStateForUser(userId);
  const isPro = Boolean(state.entitlements?.canUseMultiDevice);
  if (!isPro) {
    res.status(403).json({
      success: false,
      code: 'NOVASAFE_SUBSCRIPTION_REQUIRED',
      message: 'Single-device login is a Pro security feature.',
    });
    return;
  }
  const enabled = Boolean(req.body?.enabled);
  const singleDeviceLoginEnabled = await setSingleDeviceLogin(userId, enabled);
  res.status(200).json({ success: true, singleDeviceLoginEnabled });
};

export const removeDevice = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const sessionId = String(req.params.id || '').trim();
  if (!sessionId) {
    res.status(400).json({ success: false, message: 'Session id is required' });
    return;
  }
  const result = await removeDeviceSession({
    userId,
    sessionId,
    currentTokenId: req.tokenId || null,
  });
  if (!result.ok) {
    res.status(400).json({ success: false, message: result.message });
    return;
  }
  res.status(200).json({ success: true, message: result.message });
};

export const revokeOtherSessions = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  if (!req.tokenId) {
    res.status(400).json({ success: false, message: 'Current session token not found' });
    return;
  }
  const result = await revokeAllSessionsExceptCurrent(userId, req.tokenId);
  res.status(200).json({
    success: true,
    revokedCount: result.revokedCount,
    message: 'Revoked all other sessions',
  });
};

export const removeOtherDevices = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const keepDeviceKey = deviceKeyFromReq(req);
  if (!keepDeviceKey) {
    res.status(400).json({ success: false, message: 'deviceId is required' });
    return;
  }
  const result = await removeAllDevicesExceptCurrent(
    userId,
    keepDeviceKey,
    req.tokenId || null,
  );
  res.status(200).json({
    success: true,
    removedDevices: result.removedDevices,
    revokedSessions: result.revokedSessions,
    message: 'Removed all other devices',
  });
};

export const getDeviceLoginAlerts = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  // Trusted devices only; never return alerts for the caller's own deviceKey.
  const alerts = await listPendingLoginAlerts(userId, {
    callerDeviceKey: deviceKeyFromReq(req),
  });
  res.status(200).json({
    success: true,
    alerts: (alerts || []).map((a: Record<string, unknown>) => ({
      id: (a._id as { toString(): string })?.toString?.(),
      kind: a.kind,
      deviceKey: a.deviceKey,
      deviceName: a.deviceName,
      platform: a.platform,
      locationLabel: a.locationLabel,
      ipAddress: a.ipAddress,
      createdAt: a.createdAt,
    })),
  });
};

export const getDeviceLoginAlertStatus = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const alertId = String(req.params.id || req.query.alertId || '').trim();
  const result = await getLoginAlertStatus(userId, alertId);
  if (!result.ok) {
    res.status(404).json({ success: false, message: result.message });
    return;
  }
  res.status(200).json({
    success: true,
    status: result.status,
    deviceKey: result.deviceKey,
    deviceName: result.deviceName,
    platform: result.platform,
  });
};

export const registerPushToken = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const ctx = getRequestContext();
  const deviceKey = String(
    req.body?.deviceId ||
      ctx?.snapshot.deviceId ||
      req.headers['x-device-id'] ||
      '',
  ).trim();
  const token = String(req.body?.token || req.body?.pushToken || '').trim();
  const platform = req.body?.platform ? String(req.body.platform) : null;
  const result = await registerDevicePushToken({
    userId,
    deviceKey,
    token,
    platform,
  });
  if (!result.ok) {
    res.status(400).json({ success: false, message: result.message });
    return;
  }
  res.status(200).json({ success: true, message: result.message });
};

export const postDeviceLoginConsent = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const action = String(req.body?.action || '').toLowerCase();
  if (action !== 'its_me' && action !== 'not_me') {
    res.status(400).json({ success: false, message: 'action must be its_me or not_me' });
    return;
  }
  const alertId = String(req.body?.alertId || req.params.id || '');
  const result = await resolveLoginAlert(userId, alertId, action, {
    actorDeviceKey: deviceKeyFromReq(req),
    req,
  });
  if (!result.ok) {
    res.status(400).json({ success: false, message: result.message });
    return;
  }
  res.status(200).json({ success: true, message: result.message });
};

export const requestDeviceLoginOtp = async (req: Request, res: Response): Promise<void> => {
  const { getDeviceLoginOtpService } = await import(
    '../../auth/services/device-login-otp.service'
  );
  const alertId = String(req.params.id || req.body?.alertId || '');
  const result = await getDeviceLoginOtpService().requestOtp(req, alertId);
  res.status(result.status).json(result.body);
};

export const verifyDeviceLoginOtp = async (req: Request, res: Response): Promise<void> => {
  const { getDeviceLoginOtpService } = await import(
    '../../auth/services/device-login-otp.service'
  );
  const alertId = String(req.params.id || req.body?.alertId || '');
  const otp = String(req.body?.otp || req.body?.code || '');
  const result = await getDeviceLoginOtpService().verifyOtp(req, alertId, otp);
  res.status(result.status).json(result.body);
};

export const claimWebQrLogin = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const { getWebLoginService } = await import('../../auth/services/web-login.service');
  const result = await getWebLoginService().claimQr(
    req,
    userId,
    String(req.body?.challengeId || ''),
    String(req.body?.secret || ''),
  );
  res.status(result.status).json(result.body);
};

export const listWebAppCodeChallenges = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const { getWebLoginService } = await import('../../auth/services/web-login.service');
  const email = String(req.user?.email || '');
  const result = await getWebLoginService().listPendingAppCodes(userId, email);
  res.status(result.status).json(result.body);
};

export const publishWebAppCode = async (req: Request, res: Response): Promise<void> => {
  const userId = userIdFromReq(req);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return;
  }
  const { getWebLoginService } = await import('../../auth/services/web-login.service');
  const email = String(req.user?.email || '');
  const result = await getWebLoginService().publishAppCode(
    userId,
    email,
    String(req.body?.challengeId || ''),
  );
  res.status(result.status).json(result.body);
};
