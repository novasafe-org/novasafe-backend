import crypto from 'node:crypto';
import type { Request } from 'express';
import { ObjectId } from '../../../database/object-id';
import { authConfig } from '../../../config/auth.config';
import { getRequestContext } from '../../../shared/request-context';
import { ClientPlatform, RequestSource } from '../../../shared/request-context/types/request-source.types';
import { logger } from '../../../shared/logger';
import { resolveClientIp, resolveDeviceInfo } from '../helpers/device.helper';
import { toAuthUser } from '../helpers/auth-user.helper';
import type { ISession } from '../../../database/schemas/sessions';
import { getSessionRepository } from '../repositories/session.repository';
import { getJwtTokenService } from '../tokens/jwt.token.service';
import type {
  AuthDeviceBlockedResponse,
  AuthSuccessResponse,
  VaultOAuthUserRow,
} from '../types/auth.types';
import {
  evaluateDeviceLogin,
  registerTrustedDeviceForLogin,
  resolveDeviceKey,
  touchSessionDeviceId,
} from './device-trust.service';
import { isMobileAppClient } from '../helpers/mobile-client.helper';
import {
  evaluateSessionRisk,
  hashDeviceFingerprint,
  ipRangePrefix,
  parseRefreshExpiresInMs,
} from './session-risk.service';

export class AuthResponseService {
  constructor(
    private readonly sessions = getSessionRepository(),
    private readonly tokens = getJwtTokenService(),
  ) {}

  async buildFullSession(
    req: Request,
    user: VaultOAuthUserRow,
    options?: {
      requiresMasterPasswordSetup?: boolean;
      requiresVaultSetup?: boolean;
      oauthIntent?: string;
      /** How this session was established (stored on the session row). */
      loginType?: 'password' | 'qr' | 'app_code' | 'google' | 'apple' | 'extension' | string;
      /** Trusted mobile QR/app-code claim — skip It’s me pending consent. */
      skipDeviceConsent?: boolean;
    },
  ): Promise<AuthSuccessResponse | AuthDeviceBlockedResponse> {
    const userId = user._id.toString();
    const deviceDecision = await evaluateDeviceLogin(req, userId);

    if (deviceDecision.allowed === false) {
      logger.warn('Login blocked — new device over free plan limit', {
        userId,
        code: deviceDecision.code,
        trustedDeviceCount: deviceDecision.policy.trustedDeviceCount,
      });
      if (deviceDecision.code === 'NOVASAFE_SINGLE_DEVICE_LOGIN') {
        const { recordDeviceLoginAlert } = await import(
          '../../settings/services/device-sessions.service'
        );
        const device = resolveDeviceInfo(req);
        await recordDeviceLoginAlert({
          userId,
          deviceKey: resolveDeviceKey(req),
          deviceName: device.deviceName,
          platform: device.platform,
          locationLabel: deviceDecision.conflict?.locationLabel || null,
          ipAddress: resolveClientIp(req),
          kind: 'single_device_conflict',
        });
      }
      return {
        success: false,
        source: req.source,
        code: deviceDecision.code,
        message: deviceDecision.message,
        entitlement: 'canUseMultiDevice',
        subscription: deviceDecision.subscription,
        devicePolicy: deviceDecision.policy,
        conflict: deviceDecision.conflict,
      };
    }

    const deviceKey = deviceDecision.deviceKey;
    const platformCtx = getRequestContext();
    const snap = platformCtx?.snapshot;
    const isWebClient =
      snap?.platform === ClientPlatform.Web || snap?.declaredSource === RequestSource.WebApp;
    /** Refresh + adaptive rotation are native mobile app only. */
    const issueMobileRefresh = isMobileAppClient(req);
    const tokenResult = this.tokens.generateAccessToken(
      {
        id: userId,
        email: user.email,
        name: user.name,
        picture: user.picture || user.avatar_url,
      },
      isWebClient ? { expiresIn: authConfig.jwt.webAccessExpiresIn } : undefined,
    );
    const refresh = issueMobileRefresh ? this.tokens.generateRefreshToken() : null;
    const now = new Date();
    const refreshExpiresAt = refresh
      ? new Date(now.getTime() + parseRefreshExpiresInMs())
      : null;

    const ipAddress = resolveClientIp(req);
    const device = resolveDeviceInfo(req);
    const osVersion = String(req.body?.deviceOsVersion || '').trim();
    const geoCountry = String(snap?.flags?.geoCountry || req.headers['x-client-country'] || '').trim().toUpperCase();
    const geoRegion = String(snap?.region || req.headers['x-client-region'] || '').trim().toUpperCase();
    const fingerprint = hashDeviceFingerprint(deviceKey, device.platform, osVersion);

    const loginType = String(options?.loginType || 'password').trim() || 'password';
    const sessionPayload: Record<string, unknown> = {
      userId: new ObjectId(userId),
      tokenId: tokenResult.tokenId,
      revoked: false,
      source: platformCtx?.legacySource ?? req.source ?? 'mobile',
      loginType,
      ipAddress,
      deviceName: device.deviceName,
      platform: device.platform,
      userAgent: device.userAgent,
      deviceId: deviceKey,
      locationLabel:
        [geoRegion, geoCountry].filter(Boolean).join(', ') ||
        (geoCountry ? geoCountry : undefined),
      appVersion: String(req.body?.appVersion || req.headers['x-app-version'] || '').trim() || undefined,
      createdAt: now,
      lastActivity: now,
      ...(platformCtx ? platformCtx.toSessionFields() : {}),
    };

    if (issueMobileRefresh && refresh && refreshExpiresAt) {
      const risk = evaluateSessionRisk(
        {
          deviceFingerprint: fingerprint,
          deviceId: deviceKey,
          osVersion,
          lastIpPrefix: ipRangePrefix(ipAddress),
          lastGeoCountry: geoCountry || null,
          lastGeoRegion: geoRegion || null,
          biometricFailCount: 0,
          nextRotationAt: new Date(now.getTime() + authConfig.session.baseRotationMs),
          rotationIntervalMs: authConfig.session.baseRotationMs,
        },
        {
          deviceId: deviceKey,
          platform: device.platform,
          osVersion,
          ipAddress,
          geoCountry,
          geoRegion,
          now,
        },
      );
      Object.assign(sessionPayload, {
        refreshTokenHash: refresh.tokenHash,
        refreshExpiresAt,
        refreshRotatedAt: now,
        deviceFingerprint: fingerprint,
        osVersion: osVersion || null,
        lastIpPrefix: ipRangePrefix(ipAddress),
        lastGeoCountry: geoCountry || null,
        lastGeoRegion: geoRegion || null,
        biometricFailCount: 0,
        rotationIntervalMs: risk.rotationIntervalMs || authConfig.session.baseRotationMs,
        nextRotationAt: new Date(
          now.getTime() + (risk.rotationIntervalMs || authConfig.session.baseRotationMs),
        ),
        riskSignals: [],
        preferredStepUp: null,
      });
    }

    await this.sessions.create(sessionPayload as Partial<ISession>);
    const pendingDeviceConsent = await registerTrustedDeviceForLogin(req, userId, deviceKey, {
      skipConsent: Boolean(options?.skipDeviceConsent),
    });
    await touchSessionDeviceId(tokenResult.tokenId, deviceKey);

    let deviceTrust: { token: string; expiresAt: string } | null = null;
    if (!pendingDeviceConsent && issueMobileRefresh) {
      const { issueDeviceTrustForDevice, resolveHardwareFingerprint } = await import(
        './device-silent-resume.service'
      );
      deviceTrust = await issueDeviceTrustForDevice({
        userId,
        deviceKey,
        hardwareFingerprint: resolveHardwareFingerprint(req),
      });
    }

    logger.info('Auth session created', {
      userId,
      platform: device.platform,
      deviceKey,
      trustedDeviceCount: deviceDecision.policy.trustedDeviceCount,
      mobileRefresh: issueMobileRefresh,
      pendingConsent: Boolean(pendingDeviceConsent),
      deviceTrustIssued: Boolean(deviceTrust),
    });

    const nextRotationAt = sessionPayload.nextRotationAt as Date | undefined;

    return {
      success: true,
      source: req.source,
      token: tokenResult.token,
      accessToken: tokenResult.token,
      refreshToken: refresh?.token ?? null,
      user: toAuthUser(user),
      requiresMasterPasswordSetup: Boolean(options?.requiresMasterPasswordSetup),
      requiresVaultSetup: Boolean(options?.requiresVaultSetup),
      oauthIntent: options?.oauthIntent,
      devicePolicy: deviceDecision.policy,
      pendingDeviceConsent: pendingDeviceConsent ?? null,
      deviceTrust,
      sessionPolicy:
        issueMobileRefresh && nextRotationAt
          ? {
              nextRotationAt: nextRotationAt.toISOString(),
              rotationIntervalMs: Number(sessionPayload.rotationIntervalMs),
              requiresStepUp: null,
              riskSignals: [],
            }
          : undefined,
    };
  }

  buildOauthPendingResponse(
    req: Request,
    user: VaultOAuthUserRow,
    provider: 'google' | 'apple',
    oauthIntent: string,
  ) {
    const tokenPack = this.tokens.generateOauthPendingToken(
      {
        id: user._id.toString(),
        email: user.email,
        name: user.name,
        picture: user.picture || user.avatar_url,
      },
      provider,
    );
    return {
      success: true as const,
      source: req.source,
      requiresOtpVerification: true,
      tempSessionToken: tokenPack.token,
      authProvider: provider,
      oauthIntent,
      user: toAuthUser(user),
    };
  }

  static randomOtp(): string {
    return `${crypto.randomInt(100_000, 1_000_000)}`;
  }

  otpExpiresAt(): Date {
    return new Date(Date.now() + authConfig.otp.ttlMs);
  }
}

let authResponseService: AuthResponseService | null = null;
export const getAuthResponseService = (): AuthResponseService => {
  if (!authResponseService) authResponseService = new AuthResponseService();
  return authResponseService;
};

// Re-export for callers that need device key before session exists
export { resolveDeviceKey };
