import crypto from 'node:crypto';
import type { Request } from 'express';
import { ObjectId } from '../../../database/object-id';
import { COLLECTIONS } from '../../../database/collections';
import { getNativeMongo } from '../../../database/adapters/native-mongo.adapter';
import { getUserRepository } from '../repositories/user.repository';
import { getAuthResponseService } from './auth-response.service';
import { resolveDeviceInfo, resolveClientIp } from '../helpers/device.helper';
import { resolveDeviceKey } from './device-trust.service';
import { logger } from '../../../shared/logger';

const db = getNativeMongo();

/** App-code validity window (design TBD 30s–60s; ship 60s). */
export const WEB_APP_CODE_TTL_MS = 60 * 1000;
/** QR challenge validity while the browser waits for a scan. */
export const WEB_QR_CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type WebLoginType = 'qr' | 'app_code';

type ChallengeDoc = {
  _id?: ObjectId;
  challengeId: string;
  type: WebLoginType;
  secretHash: string;
  status:
    | 'pending'
    | 'awaiting_approval'
    | 'code_ready'
    | 'ready'
    | 'completed'
    | 'expired'
    | 'rejected';
  email?: string | null;
  userId?: ObjectId | null;
  codeHash?: string | null;
  codePlain?: string | null;
  accessToken?: string | null;
  alertId?: string | null;
  expiresAt: Date;
  createdAt: Date;
  webDeviceKey?: string | null;
  webDeviceName?: string | null;
  webPlatform?: string | null;
  ipAddress?: string | null;
};

const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

const newId = () => crypto.randomBytes(16).toString('hex');

const col = () => db.getDb().collection(COLLECTIONS.webLoginChallenges);

async function findChallenge(challengeId: string): Promise<ChallengeDoc | null> {
  const row = await col().findOne({ challengeId: String(challengeId || '').trim() });
  return row as ChallengeDoc | null;
}

function isExpired(doc: ChallengeDoc): boolean {
  return !doc.expiresAt || new Date(doc.expiresAt).getTime() <= Date.now();
}

export class WebLoginService {
  constructor(
    private readonly users = getUserRepository(),
    private readonly authResponse = getAuthResponseService(),
  ) {}

  /** Public: browser starts a QR login wait. */
  async startQr(req: Request) {
    const challengeId = newId();
    const secret = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + WEB_QR_CHALLENGE_TTL_MS);
    const device = resolveDeviceInfo(req);
    const deviceKey = resolveDeviceKey(req);

    await col().insertOne({
      challengeId,
      type: 'qr',
      secretHash: hash(secret),
      status: 'pending',
      expiresAt,
      createdAt: new Date(),
      webDeviceKey: deviceKey,
      webDeviceName: device.deviceName,
      webPlatform: device.platform,
      ipAddress: resolveClientIp(req),
    });

    const qrPayload = `novasafe://web-login?c=${encodeURIComponent(challengeId)}&s=${encodeURIComponent(secret)}`;

    return {
      status: 200,
      body: {
        success: true,
        challengeId,
        secret,
        qrPayload,
        expiresInSeconds: Math.floor(WEB_QR_CHALLENGE_TTL_MS / 1000),
      },
    };
  }

  /**
   * Mobile scan: issue the web session immediately (no It’s me hold).
   * Sends an informational “new device login detected” push only — no approve/reject.
   */
  async claimQr(req: Request, userId: string, challengeIdRaw: string, secretRaw: string) {
    const challengeId = String(challengeIdRaw || '').trim();
    const secret = String(secretRaw || '').trim();
    if (!challengeId || !secret) {
      return { status: 400, body: { success: false, message: 'Challenge id and secret are required.' } };
    }

    const doc = await findChallenge(challengeId);
    if (!doc || doc.type !== 'qr' || doc.secretHash !== hash(secret)) {
      return {
        status: 400,
        body: {
          success: false,
          message: 'This QR code is invalid or has expired. Generate a new one on the web.',
        },
      };
    }
    if (isExpired(doc)) {
      if (doc.status === 'pending' || doc.status === 'awaiting_approval') {
        await col().updateOne({ challengeId }, { $set: { status: 'expired' } });
      }
      return {
        status: 400,
        body: {
          success: false,
          message: 'This QR code is invalid or has expired. Generate a new one on the web.',
        },
      };
    }
    // Idempotent: same phone re-scans after a successful claim.
    if (
      (doc.status === 'ready' || doc.status === 'completed') &&
      doc.userId &&
      String(doc.userId) === userId
    ) {
      return {
        status: 200,
        body: {
          success: true,
          status: doc.status,
          message: 'Web sign-in already completed.',
        },
      };
    }
    if (doc.status !== 'pending' && doc.status !== 'awaiting_approval') {
      return { status: 400, body: { success: false, message: 'This QR code was already used.' } };
    }

    const user = await this.users.findByIdActive(userId);
    if (!user) {
      return { status: 401, body: { success: false, message: 'Authentication required' } };
    }

    // Atomic claim — concurrent scans lose here (already used).
    const claimResult = await col().updateOne(
      {
        challengeId,
        type: 'qr',
        secretHash: hash(secret),
        status: { $in: ['pending', 'awaiting_approval'] },
      },
      {
        $set: {
          status: 'ready',
          userId: new ObjectId(userId),
          alertId: null,
          claimedAt: new Date(),
        },
      },
    );
    if (claimResult.modifiedCount !== 1) {
      return { status: 400, body: { success: false, message: 'This QR code was already used.' } };
    }

    const session = await this.authResponse.buildFullSession(req, user as never, {
      loginType: 'qr',
      skipDeviceConsent: true,
    });
    if (!session.success) {
      await col().updateOne(
        { challengeId },
        { $set: { status: 'expired', accessToken: null, resolvedAt: new Date() } },
      );
      return { status: 403, body: session };
    }

    const token = session.accessToken || session.token;
    await col().updateOne(
      { challengeId },
      {
        $set: {
          status: 'ready',
          accessToken: token,
          resolvedAt: new Date(),
        },
      },
    );

    const webName = String(doc.webDeviceName || 'Web browser');
    const webPlatform = String(doc.webPlatform || 'web');
    const ipAddress = doc.ipAddress ? String(doc.ipAddress) : resolveClientIp(req);
    const locationBit = ipAddress ? ` · ${ipAddress}` : '';

    // Informational only — no It’s me / Not me. Tap → Manage Devices.
    try {
      const { notifyTrustedDevices } = await import(
        '../../settings/services/device-sessions.service'
      );
      await notifyTrustedDevices(userId, null, {
        title: 'New device login detected',
        body: `${webName} (${webPlatform})${locationBit} signed in via QR.`,
        data: {
          type: 'web_qr_heads_up',
          loginType: 'qr',
          deviceName: webName,
          platform: webPlatform,
          challengeId,
          deepLink: '/vault/settings/devices',
        },
      });
    } catch (error) {
      logger.warn('QR heads-up push failed', {
        challengeId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    logger.info('Web QR login claimed', { challengeId, userId });
    return {
      status: 200,
      body: {
        success: true,
        status: 'ready',
        message: 'Web sign-in approved.',
      },
    };
  }

  /**
   * Legacy: It’s me on an old awaiting_approval QR challenge (pre-instant-claim).
   * Kept so in-flight alerts from older builds still finalize.
   */
  async finalizeQrAfterApproval(req: Request, userId: string, alertIdRaw: string) {
    const alertId = String(alertIdRaw || '').trim();
    if (!alertId) return;
    const doc = (await col().findOne({
      type: 'qr',
      alertId,
      status: 'awaiting_approval',
      userId: new ObjectId(userId),
    })) as ChallengeDoc | null;
    if (!doc || isExpired(doc)) return;

    const user = await this.users.findByIdActive(userId);
    if (!user) return;

    const session = await this.authResponse.buildFullSession(req, user as never, {
      loginType: 'qr',
      skipDeviceConsent: true,
    });
    if (!session.success) {
      logger.warn('QR finalize failed to build session', { alertId, userId });
      return;
    }
    const token = session.accessToken || session.token;
    await col().updateOne(
      { challengeId: doc.challengeId },
      {
        $set: {
          status: 'ready',
          accessToken: token,
          resolvedAt: new Date(),
        },
      },
    );
    logger.info('Web QR login finalized after approval', {
      challengeId: doc.challengeId,
      alertId,
      userId,
    });
  }

  /** Legacy: Not me on an old awaiting_approval QR challenge. */
  async cancelQrAfterRejection(alertIdRaw: string) {
    const alertId = String(alertIdRaw || '').trim();
    if (!alertId) return;
    await col().updateMany(
      { type: 'qr', alertId, status: 'awaiting_approval' },
      { $set: { status: 'rejected', accessToken: null, resolvedAt: new Date() } },
    );
  }

  /** Public: browser polls until mobile claims the QR. */
  async pollQr(challengeIdRaw: string, secretRaw: string) {
    const challengeId = String(challengeIdRaw || '').trim();
    const secret = String(secretRaw || '').trim();
    const doc = await findChallenge(challengeId);
    if (!doc || doc.type !== 'qr' || doc.secretHash !== hash(secret)) {
      return { status: 404, body: { success: false, message: 'Login request not found.' } };
    }
    if (
      isExpired(doc) &&
      (doc.status === 'pending' || doc.status === 'awaiting_approval')
    ) {
      await col().updateOne({ challengeId }, { $set: { status: 'expired' } });
      return { status: 200, body: { success: true, status: 'expired', message: 'This QR code expired. Start again.' } };
    }
    if (doc.status === 'rejected') {
      return {
        status: 200,
        body: {
          success: true,
          status: 'rejected',
          message: 'That sign-in was blocked on your phone.',
        },
      };
    }
    if (doc.status === 'awaiting_approval') {
      return { status: 200, body: { success: true, status: 'pending' } };
    }
    if (doc.status === 'ready' && doc.accessToken) {
      const token = doc.accessToken;
      await col().updateOne(
        { challengeId },
        { $set: { status: 'completed', accessToken: null, completedAt: new Date() } },
      );
      return {
        status: 200,
        body: {
          success: true,
          status: 'ready',
          accessToken: token,
          token,
        },
      };
    }
    if (doc.status === 'completed') {
      return { status: 200, body: { success: true, status: 'completed', message: 'Already signed in.' } };
    }
    return { status: 200, body: { success: true, status: 'pending' } };
  }

  /** Public: email-first app-code start. */
  async startAppCode(req: Request, emailRaw: string) {
    const email = String(emailRaw || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { status: 400, body: { success: false, message: 'Enter a valid email address.' } };
    }

    const challengeId = newId();
    const secret = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + WEB_APP_CODE_TTL_MS);
    const user = await this.users.findByEmail(email);
    const device = resolveDeviceInfo(req);
    const code = user ? `${crypto.randomInt(100_000, 1_000_000)}` : null;

    await col().insertOne({
      challengeId,
      type: 'app_code',
      secretHash: hash(secret),
      status: code ? 'code_ready' : 'pending',
      email,
      userId: user?._id ? new ObjectId(user._id.toString()) : null,
      codeHash: code ? hash(code) : null,
      codePlain: code,
      expiresAt,
      createdAt: new Date(),
      codePublishedAt: code ? new Date() : null,
      webDeviceKey: resolveDeviceKey(req),
      webDeviceName: device.deviceName,
      webPlatform: device.platform,
      ipAddress: resolveClientIp(req),
    });

    // Push includes the 6-digit code (product requirement). Tap → Manage Devices.
    if (user?._id && code) {
      try {
        const { notifyTrustedDevices } = await import(
          '../../settings/services/device-sessions.service'
        );
        const locationBit = (() => {
          const country = String(req.headers['x-client-country'] || '').trim().toUpperCase();
          const region = String(req.headers['x-client-region'] || '').trim().toUpperCase();
          const label = [region, country].filter(Boolean).join(', ');
          return label ? ` · ${label}` : '';
        })();
        await notifyTrustedDevices(String(user._id), null, {
          title: 'Web sign-in code',
          body: `Code ${code} — enter on the web (${device.deviceName || 'browser'})${locationBit}. Valid 1 minute.`,
          data: {
            type: 'web_app_code_login',
            loginType: 'app_code',
            challengeId,
            code,
            expiresAt: expiresAt.toISOString(),
            deviceName: String(device.deviceName || 'Web browser'),
            platform: String(device.platform || 'web'),
            deepLink: '/vault/settings/devices',
          },
        });
      } catch (error) {
        logger.warn('App-code login push failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Anti-enumeration: same shape whether or not the account exists.
    return {
      status: 200,
      body: {
        success: true,
        challengeId,
        secret,
        expiresInSeconds: Math.floor(WEB_APP_CODE_TTL_MS / 1000),
        message: 'Open NovaSafe on your phone and enter the code shown under Devices.',
      },
    };
  }

  /** Mobile: list pending app-code challenges for the signed-in user (to show/generate a code). */
  async listPendingAppCodes(userId: string, email: string) {
    const normalized = String(email || '').trim().toLowerCase();
    const now = new Date();
    const rows = await col()
      .find({
        type: 'app_code',
        status: { $in: ['pending', 'code_ready'] },
        expiresAt: { $gt: now },
        $or: [{ userId: new ObjectId(userId) }, ...(normalized ? [{ email: normalized }] : [])],
      })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();

    return {
      status: 200,
      body: {
        success: true,
        challenges: rows.map((r) => ({
          challengeId: String(r.challengeId),
          status: String(r.status),
          email: r.email ? String(r.email) : null,
          expiresAt: r.expiresAt ? new Date(r.expiresAt as Date).toISOString() : null,
          /** Only returned after this device published a code (plaintext kept briefly). */
          code: r.status === 'code_ready' && r.codePlain ? String(r.codePlain) : null,
        })),
      },
    };
  }

  /** Mobile: generate+publish a 6-digit code for a pending challenge owned by this user. */
  async publishAppCode(userId: string, email: string, challengeIdRaw: string) {
    const challengeId = String(challengeIdRaw || '').trim();
    const doc = await findChallenge(challengeId);
    if (!doc || doc.type !== 'app_code' || isExpired(doc)) {
      return { status: 400, body: { success: false, message: 'This sign-in request expired. Start again on the web.' } };
    }
    if (doc.status === 'code_ready' && doc.codePlain) {
      return {
        status: 200,
        body: {
          success: true,
          challengeId,
          code: String(doc.codePlain),
          expiresAt: new Date(doc.expiresAt).toISOString(),
        },
      };
    }
    if (doc.status !== 'pending') {
      return { status: 400, body: { success: false, message: 'This sign-in request is no longer available.' } };
    }

    const normalized = String(email || '').trim().toLowerCase();
    const owns =
      (doc.userId && String(doc.userId) === userId) ||
      (doc.email && normalized && String(doc.email).toLowerCase() === normalized);
    if (!owns) {
      return { status: 403, body: { success: false, message: 'This sign-in request is for a different account.' } };
    }

    const code = `${crypto.randomInt(100_000, 1_000_000)}`;
    const expiresAt = new Date(Date.now() + WEB_APP_CODE_TTL_MS);

    await col().updateOne(
      { challengeId },
      {
        $set: {
          status: 'code_ready',
          codeHash: hash(code),
          codePlain: code,
          userId: new ObjectId(userId),
          expiresAt,
          codePublishedAt: new Date(),
        },
      },
    );

    try {
      const { notifyTrustedDevices } = await import(
        '../../settings/services/device-sessions.service'
      );
      const webName = String(doc.webDeviceName || 'Web browser');
      await notifyTrustedDevices(userId, null, {
        title: 'Web sign-in code',
        body: `Code ${code} — enter on the web (${webName}). Valid 1 minute.`,
        data: {
          type: 'web_app_code_login',
          loginType: 'app_code',
          challengeId,
          code,
          expiresAt: expiresAt.toISOString(),
          deviceName: webName,
          platform: String(doc.webPlatform || 'web'),
          deepLink: '/vault/settings/devices',
        },
      });
    } catch (error) {
      logger.warn('App-code republish push failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return {
      status: 200,
      body: {
        success: true,
        challengeId,
        code,
        expiresAt: expiresAt.toISOString(),
        expiresInSeconds: Math.floor(WEB_APP_CODE_TTL_MS / 1000),
      },
    };
  }

  /** Public: verify 6-digit code and issue session. */
  async verifyAppCode(req: Request, challengeIdRaw: string, secretRaw: string, codeRaw: string) {
    const challengeId = String(challengeIdRaw || '').trim();
    const secret = String(secretRaw || '').trim();
    const code = String(codeRaw || '').replace(/\D/g, '');
    if (!challengeId || !secret) {
      return { status: 400, body: { success: false, message: 'Sign-in session expired. Start again.' } };
    }
    if (!/^\d{6}$/.test(code)) {
      return { status: 400, body: { success: false, message: 'Enter the 6-digit code from your phone.' } };
    }

    const doc = await findChallenge(challengeId);
    if (!doc || doc.type !== 'app_code' || doc.secretHash !== hash(secret)) {
      return { status: 400, body: { success: false, message: 'Sign-in session expired. Start again.' } };
    }
    if (isExpired(doc)) {
      return { status: 400, body: { success: false, message: 'That code expired. Start again on the web and get a new code on your phone.' } };
    }
    if (doc.status !== 'code_ready' || !doc.codeHash) {
      return {
        status: 400,
        body: {
          success: false,
          message: 'Open Devices in the NovaSafe app and wait for the code to appear, then try again.',
        },
      };
    }
    if (doc.codeHash !== hash(code)) {
      return { status: 400, body: { success: false, message: 'Incorrect code. Check the digits on your phone and try again.' } };
    }
    if (!doc.userId) {
      return { status: 400, body: { success: false, message: 'Could not complete sign-in. Start again.' } };
    }

    const user = await this.users.findByIdActive(String(doc.userId));
    if (!user) {
      return { status: 400, body: { success: false, message: 'Could not complete sign-in. Start again.' } };
    }

    const session = await this.authResponse.buildFullSession(req, user as never, {
      loginType: 'app_code',
      skipDeviceConsent: true,
    });
    if (!session.success) {
      return { status: 403, body: session };
    }

    await col().updateOne(
      { challengeId },
      {
        $set: {
          status: 'completed',
          codePlain: null,
          accessToken: null,
          completedAt: new Date(),
        },
      },
    );

    return { status: 200, body: { ...session, loginType: 'app_code' } };
  }
}

let webLoginService: WebLoginService | null = null;
export const getWebLoginService = (): WebLoginService => {
  if (!webLoginService) webLoginService = new WebLoginService();
  return webLoginService;
};
