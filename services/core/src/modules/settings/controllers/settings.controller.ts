import bcrypt from 'bcryptjs';
import { Request, Response } from 'express';
import { ObjectId } from '../../../database/object-id';
import { COLLECTIONS } from '../../../database/collections';
import { getNativeMongo } from '../../../database/adapters/native-mongo.adapter';
import { AppError } from '../../../shared/errors';
import { bumpVaultDataRevision } from '../../vault/services/vault-items.service';
import { assertEntitlementWithRefresh } from '../../subscriptions/services/subscription.service';
import {
  applySyncSettingsCacheHeaders,
  logSettingsSync,
  subscriptionSnapshot,
} from '../utils/settings-sync-log.util';
import { performAccountDeletion } from '../services/account-deletion.service';
import {
  deleteExportHistory,
  downloadLegacyExportPayload,
  generateVaultCsv,
  getSampleCsv,
  importCsvRows,
  listExportHistory,
  parseScope,
  previewCsvRows,
  recordExportAudit,
  sha256Hex,
} from '../services/export-import.service';
import {
  assertSensitiveReauth,
  stampSensitiveReauthFromPasswordVerify,
} from '../services/sensitive-reauth.service';

const db = getNativeMongo();

const getSessionFreshness = (lastActivity?: Date | string | null): 'recently_active' | 'offline' => {
  if (!lastActivity) return 'offline';
  const at = new Date(lastActivity).getTime();
  if (Number.isNaN(at)) return 'offline';
  const diffMinutes = (Date.now() - at) / (1000 * 60);
  return diffMinutes <= 30 ? 'recently_active' : 'offline';
};

const parseUserAgent = (userAgent?: string, fallbackPlatform?: string, fallbackDeviceName?: string) => {
  const ua = String(userAgent || '').toLowerCase();
  const platformRaw = String(fallbackPlatform || '').toLowerCase();
  const platform = ua.includes('android') || platformRaw.includes('android')
    ? 'android'
    : ua.includes('iphone') || ua.includes('ipad') || ua.includes('ios') || platformRaw.includes('ios')
      ? 'ios'
      : ua.includes('windows') || platformRaw.includes('windows')
        ? 'windows'
        : ua.includes('mac os') || ua.includes('macintosh') || platformRaw.includes('mac')
          ? 'macos'
          : ua.includes('linux')
            ? 'linux'
            : 'web';

  const deviceType = ua.includes('ipad') || (ua.includes('tablet'))
    ? 'tablet'
    : ua.includes('iphone') || ua.includes('android') || platform === 'ios'
      ? 'mobile'
      : 'desktop';

  const browser = ua.includes('edg/')
    ? 'Edge'
    : ua.includes('opr/') || ua.includes('opera')
      ? 'Opera'
      : ua.includes('firefox')
        ? 'Firefox'
        : ua.includes('safari') && !ua.includes('chrome')
          ? 'Safari'
          : ua.includes('chrome')
            ? 'Chrome'
            : 'NovaSafe Mobile';

  const os = platform === 'android'
    ? 'Android'
    : platform === 'ios'
      ? 'iOS'
      : platform === 'windows'
        ? 'Windows'
        : platform === 'macos'
          ? 'macOS'
          : platform === 'linux'
            ? 'Linux'
            : 'Web';

  const deviceName = String(fallbackDeviceName || '').trim();
  const displayName = deviceName && !/unknown/i.test(deviceName)
    ? deviceName
    : `${browser} on ${os}`;

  return {
    platform,
    deviceType,
    browser,
    os,
    model: deviceName || null,
    displayName,
  };
};

const getUserObjectId = (req: Request): ObjectId | null => {
  const userId = req.user?.id;
  if (!userId || !ObjectId.isValid(userId)) return null;
  return new ObjectId(userId);
};

export const getSettings = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const user = await db.findOne(COLLECTIONS.vaultUsers, { _id: userObjectId });
  const authMethods = Array.isArray(user?.auth_methods)
    ? user.auth_methods
    : user?.passwordHash
      ? ['local']
      : [];
  const hasPassword = typeof user?.has_password === 'boolean' ? user.has_password : Boolean(user?.passwordHash);
  res.status(200).json({
    success: true,
    source: req.source,
    settings: {
      twoFactorEnabled: Boolean(user?.twoFactorEnabled),
      cloudSyncEnabled: user?.cloudSyncEnabled ?? true,
      singleDeviceLoginEnabled: Boolean(user?.singleDeviceLoginEnabled),
      notificationsEnabled: user?.notificationsEnabled ?? true,
      hasPassword,
      authMethods,
      canSetLoginPassword: !hasPassword,
      updatedAt: user?.updatedAt || user?.createdAt || null,
    },
  });
};

export const getSyncSettings = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  applySyncSettingsCacheHeaders(res);
  const user = await db.findOne(COLLECTIONS.vaultUsers, { _id: userObjectId });
  const cloudSyncEnabled = Boolean(user?.cloudSyncEnabled);
  logSettingsSync('get', {
    userId: userObjectId.toString(),
    cloudSyncEnabled,
    lastSyncedAt: user?.lastVaultSyncedAt || null,
    storedValue: user?.cloudSyncEnabled,
  });
  res.status(200).json({
    success: true,
    source: req.source,
    cloudSyncEnabled,
    lastSyncedAt: user?.lastVaultSyncedAt || null,
  });
};

export const updateSyncSettings = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  applySyncSettingsCacheHeaders(res);

  const userId = userObjectId.toString();
  const cloudSyncEnabled = Boolean(req.body?.cloudSyncEnabled);
  const deleteCloudOnDisable = Boolean(req.body?.deleteCloudOnDisable);

  logSettingsSync('update_request', {
    userId,
    requestedCloudSyncEnabled: cloudSyncEnabled,
    deleteCloudOnDisable,
  });

  if (cloudSyncEnabled) {
    const entitlement = await assertEntitlementWithRefresh(userId, 'canUseCloudSync');
    if (entitlement.ok === false) {
      const snap = subscriptionSnapshot(entitlement.state);
      logSettingsSync('update_denied', {
        userId,
        reason: 'entitlement',
        ...snap,
      });
      return void res.status(403).json({
        success: false,
        code: 'NOVASAFE_SUBSCRIPTION_REQUIRED',
        message: entitlement.message,
        entitlement: 'canUseCloudSync',
        subscription: entitlement.state,
      });
    }
    logSettingsSync('update_entitlement_ok', {
      userId,
      subscription: subscriptionSnapshot(entitlement.state),
    });
  }

  await db.updateOne(
    COLLECTIONS.vaultUsers,
    { _id: userObjectId },
    {
      $set: {
        cloudSyncEnabled,
        cloudSyncUpdatedAt: new Date(),
        source: 'mobile',
      },
    },
  );

  if (!cloudSyncEnabled && deleteCloudOnDisable) {
    await db.getDb().collection(COLLECTIONS.vaultItems).updateMany(
      { userId: userObjectId, deleted: { $ne: true }, deleted_at: null },
      { $set: { deleted: true, deleted_at: new Date(), source: 'mobile' } },
    );
  }

  await bumpVaultDataRevision(userId);

  const updated = await db.findOne(COLLECTIONS.vaultUsers, { _id: userObjectId });
  const resolvedEnabled = Boolean(updated?.cloudSyncEnabled);
  logSettingsSync('update_success', {
    userId,
    cloudSyncEnabled: resolvedEnabled,
    lastSyncedAt: updated?.lastVaultSyncedAt || null,
  });

  res.status(200).json({
    success: true,
    source: req.source,
    cloudSyncEnabled: resolvedEnabled,
    lastSyncedAt: updated?.lastVaultSyncedAt || null,
  });
};

export const getTwoFactorStatus = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const user = await db.findOne(COLLECTIONS.vaultUsers, { _id: userObjectId });
  res.status(200).json({ success: true, source: req.source, enabled: Boolean(user?.twoFactorEnabled) });
};

export const updateTwoFactorStatus = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const enabled = Boolean(req.body?.enabled);
  await db.updateOne(
    COLLECTIONS.vaultUsers,
    { _id: userObjectId },
    { $set: { twoFactorEnabled: enabled, updatedAt: new Date(), source: 'mobile' } },
  );
  res.status(200).json({ success: true, source: req.source, enabled });
};

export const changeMasterPassword = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword || String(newPassword).length < 8) {
    return void res.status(400).json({ success: false, message: 'currentPassword and strong newPassword are required' });
  }

  const user = await db.findOne(COLLECTIONS.vaultUsers, { _id: userObjectId });
  if (!user?.passwordHash) return void res.status(404).json({ success: false, message: 'User not found' });
  const valid = await bcrypt.compare(String(currentPassword), user.passwordHash);
  if (!valid) return void res.status(400).json({ success: false, message: 'Current password is incorrect' });

  const newHash = await bcrypt.hash(String(newPassword), 10);
  await db.updateOne(
    COLLECTIONS.vaultUsers,
    { _id: userObjectId },
    { $set: { passwordHash: newHash, updatedAt: new Date(), source: 'mobile' } },
  );
  res.status(200).json({ success: true, source: req.source, message: 'Password changed successfully' });
};

export const verifyMasterPassword = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const { password } = req.body || {};
  if (!password) {
    return void res.status(400).json({ success: false, message: 'password is required' });
  }
  const user = await db.findOne(COLLECTIONS.vaultUsers, { _id: userObjectId });
  if (!user?.passwordHash) return void res.status(404).json({ success: false, message: 'User not found' });
  const valid = await bcrypt.compare(String(password), user.passwordHash);
  if (!valid) return void res.status(400).json({ success: false, message: 'Invalid master password' });
  // Unlock export/import for a short window on this session.
  await stampSensitiveReauthFromPasswordVerify(req.tokenId);
  res.status(200).json({ success: true, source: req.source, verified: true });
};

export const setLoginPassword = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const { newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 8) {
    return void res.status(400).json({ success: false, message: 'A strong newPassword is required' });
  }

  const user = await db.findOne(COLLECTIONS.vaultUsers, { _id: userObjectId, deleted: { $ne: true } });
  if (!user?._id) return void res.status(404).json({ success: false, message: 'User not found' });
  if (user.passwordHash || user.has_password) {
    return void res.status(409).json({ success: false, message: 'Login password already configured' });
  }

  const now = new Date();
  const newHash = await bcrypt.hash(String(newPassword), 10);
  const existingMethods = Array.isArray(user.auth_methods) ? user.auth_methods : [];
  const authMethods = existingMethods.includes('local') ? existingMethods : [...existingMethods, 'local'];
  await db.updateOne(
    COLLECTIONS.vaultUsers,
    { _id: userObjectId },
    {
      $set: {
        passwordHash: newHash,
        has_password: true,
        auth_methods: authMethods,
        updatedAt: now,
        source: 'mobile',
      },
    },
  );

  console.info('[Settings] Local login password configured for OAuth account', { userId: userObjectId.toString() });
  res.status(200).json({
    success: true,
    source: req.source,
    message: 'Login password set successfully',
    authMethods,
    hasPassword: true,
  });
};

export const getSessions = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const sessions = await db.findMany(
    COLLECTIONS.sessions,
    { userId: userObjectId, revoked: { $ne: true } },
    { sort: { lastActivity: -1 }, limit: 20 },
  );
  const tokenId = req.tokenId;
  const mapped = sessions.map((s: any) => {
    const parsed = parseUserAgent(s.userAgent, s.platform, s.deviceName);
    const trustState = parsed.platform === 'android' || parsed.platform === 'ios' ? 'trusted' : 'needs_verification';
    const activityState = getSessionFreshness(s.lastActivity);
    return {
    id: s._id?.toString?.(),
    tokenId: s.tokenId,
    isCurrent: Boolean(tokenId && s.tokenId === tokenId),
    source: s.source || 'mobile',
    deviceName: s.deviceName || 'Current Device',
    platform: s.platform || 'android',
    ipAddress: s.ipAddress || 'Unknown',
    userAgent: s.userAgent || 'Unknown',
    parsedDevice: parsed,
    trustState,
    activityState,
    locationLabel: s.locationLabel || 'Unknown location',
    createdAt: s.createdAt,
    lastActivity: s.lastActivity,
  };});
  const dedupedMap = new Map<string, any>();
  for (const session of mapped) {
    const key = session.tokenId || session.id;
    if (!dedupedMap.has(key)) dedupedMap.set(key, session);
  }
  const deduped = Array.from(dedupedMap.values());
  const trustedCount = deduped.filter((s) => s.trustState === 'trusted' || s.isCurrent).length;
  const suspiciousCount = deduped.filter((s) => s.trustState === 'needs_verification' && !s.isCurrent).length;
  const recentActivityCount = deduped.filter((s) => s.activityState === 'recently_active').length;
  const lastSyncAt = deduped.reduce<string | null>((latest, session) => {
    const at = session.lastActivity ? new Date(session.lastActivity).getTime() : 0;
    if (!at || Number.isNaN(at)) return latest;
    if (!latest) return new Date(at).toISOString();
    return at > new Date(latest).getTime() ? new Date(at).toISOString() : latest;
  }, null);
  res.status(200).json({
    success: true,
    source: req.source,
    count: deduped.length,
    sessions: deduped,
    securityOverview: {
      activeSessions: deduped.length,
      trustedDevices: trustedCount,
      suspiciousSessions: suspiciousCount,
      recentActivity: recentActivityCount,
      lastSyncAt,
    },
  });
};

export const revokeSession = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const sessionId = req.params.id;
  if (!ObjectId.isValid(sessionId)) return void res.status(400).json({ success: false, message: 'Invalid session id' });
  await db.updateOne(
    COLLECTIONS.sessions,
    { _id: new ObjectId(sessionId), userId: userObjectId },
    {
      $set: {
        revoked: true,
        revokedAt: new Date(),
        refreshTokenHash: null,
        source: 'mobile',
      },
    },
  );
  res.status(200).json({ success: true, source: req.source, message: 'Session revoked' });
};

export const revokeAllOtherSessions = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  if (!req.tokenId) return void res.status(400).json({ success: false, message: 'Current session token not found' });
  const result = await db.getDb().collection(COLLECTIONS.sessions).updateMany(
    { userId: userObjectId, revoked: { $ne: true }, tokenId: { $ne: req.tokenId } },
    {
      $set: {
        revoked: true,
        revokedAt: new Date(),
        refreshTokenHash: null,
        source: 'mobile',
      },
    },
  );
  res.status(200).json({
    success: true,
    source: req.source,
    revokedCount: result.modifiedCount || 0,
    message: 'Signed out all other devices',
  });
};

/**
 * POST /mobile/settings/export
 *
 * Body:
 * - format, itemCount, version, checksum, fileName — audit metadata (client-built CSV)
 * - generate: true — server builds CSV v2 (items + cards + document metadata) after re-auth
 * - include: ['items'|'cards'|'documents'] or { items, cards, documents }
 * - masterPassword | confirmSensitiveAction — required for generate (and recommended always)
 *
 * Never stores CSV secrets in export history.
 */
export const createExport = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });

  const generate =
    req.body?.generate === true ||
    req.body?.generate === 'true' ||
    req.body?.mode === 'generate';

  try {
    await assertSensitiveReauth({
      userObjectId,
      tokenId: req.tokenId,
      masterPassword: req.body?.masterPassword ?? req.body?.password,
      confirmSensitiveAction: req.body?.confirmSensitiveAction,
    });

    const scope = parseScope(req.body?.include);
    let csv: string | undefined;
    let counts: Record<string, number> | undefined;
    let generatedMeta:
      | { itemCount: number; checksum: string; scope: ReturnType<typeof parseScope> }
      | undefined;

    if (generate) {
      const built = await generateVaultCsv(userObjectId.toString(), scope);
      csv = built.csv;
      counts = built.counts;
      generatedMeta = {
        itemCount: built.itemCount,
        checksum: sha256Hex(built.csv),
        scope,
      };
    }

    const audit = await recordExportAudit(
      userObjectId,
      {
        format: req.body?.format,
        itemCount: req.body?.itemCount ?? generatedMeta?.itemCount,
        version: req.body?.version,
        checksum: req.body?.checksum ?? generatedMeta?.checksum,
        fileName: req.body?.fileName,
        include: req.body?.include,
        source: typeof req.source === 'string' ? req.source : 'mobile',
      },
      generatedMeta,
    );

    res.status(201).json({
      success: true,
      source: req.source,
      message: generate ? 'Export generated' : 'Export recorded',
      data: audit,
      ...(generate
        ? {
            csv,
            counts,
            contract: {
              version: audit.version,
              clientBuilt: false,
              secretsPersisted: false,
              note: 'CSV is returned inline once; history stores metadata only.',
            },
          }
        : {
            contract: {
              version: audit.version,
              clientBuilt: true,
              secretsPersisted: false,
              note: 'Build CSV on device after reveal; POST metadata only for audit.',
            },
          }),
    });
  } catch (err) {
    if (err instanceof AppError) {
      return void res.status(err.statusCode).json(err.toJSON());
    }
    throw err;
  }
};

export const downloadExportById = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  try {
    const { buffer, fileName, contentType } = await downloadLegacyExportPayload(
      userObjectId,
      String(req.params.id || ''),
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.status(200).send(buffer);
  } catch (err) {
    if (err instanceof AppError) {
      return void res.status(err.statusCode).json(err.toJSON());
    }
    throw err;
  }
};

export const getExportHistory = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const history = await listExportHistory(userObjectId);
  res.status(200).json({ success: true, source: req.source, history });
};

export const deleteExportHistoryItem = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  try {
    const ok = await deleteExportHistory(userObjectId, String(req.params.id || ''));
    if (!ok) {
      return void res.status(404).json({ success: false, message: 'Export history not found' });
    }
    res.status(200).json({ success: true, source: req.source, message: 'Export history deleted' });
  } catch (err) {
    if (err instanceof AppError) {
      return void res.status(err.statusCode).json(err.toJSON());
    }
    throw err;
  }
};

/** GET /mobile/settings/import/csv/sample — Pro-gated sample template. */
export const downloadImportSampleCsv = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const sample = getSampleCsv();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${sample.fileName}"`);
  res.status(200).send(sample.csv);
};

/**
 * POST /mobile/settings/import/csv/preview
 * Validate + duplicate detection without writes. Requires re-auth.
 */
export const previewImportCsvData = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });

  try {
    await assertSensitiveReauth({
      userObjectId,
      tokenId: req.tokenId,
      masterPassword: req.body?.masterPassword ?? req.body?.password,
      confirmSensitiveAction: req.body?.confirmSensitiveAction,
    });
    const preview = await previewCsvRows(userObjectId.toString(), req.body?.rows);
    res.status(200).json({ success: true, source: req.source, ...preview });
  } catch (err) {
    if (err instanceof AppError) {
      return void res.status(err.statusCode).json(err.toJSON());
    }
    throw err;
  }
};

/**
 * POST /mobile/settings/import/csv
 * Apply rows with duplicateMode skip|replace|copy. Requires re-auth.
 */
export const importCsvData = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });

  try {
    await assertSensitiveReauth({
      userObjectId,
      tokenId: req.tokenId,
      masterPassword: req.body?.masterPassword ?? req.body?.password,
      confirmSensitiveAction: req.body?.confirmSensitiveAction,
    });
    const result = await importCsvRows(
      userObjectId.toString(),
      req.body?.rows,
      req.body?.duplicateMode,
    );
    res.status(200).json({ success: true, source: req.source, ...result });
  } catch (err) {
    if (err instanceof AppError) {
      return void res.status(err.statusCode).json(err.toJSON());
    }
    throw err;
  }
};

export const getAccountDeletionSummary = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const [itemCount, sessionCount, exportCount, user] = await Promise.all([
    db.getDb().collection(COLLECTIONS.vaultItems).countDocuments({ userId: userObjectId, deleted: { $ne: true } }),
    db.getDb().collection(COLLECTIONS.sessions).countDocuments({ userId: userObjectId, revoked: { $ne: true } }),
    db.getDb().collection(COLLECTIONS.exportHistory).countDocuments({ userId: userObjectId }),
    db.findOne(COLLECTIONS.vaultUsers, { _id: userObjectId }),
  ]);
  res.status(200).json({
    success: true,
    source: req.source,
    summary: {
      email: user?.email,
      name: user?.name,
      itemCount,
      sessionCount,
      exportCount,
      createdAt: user?.createdAt || null,
    },
  });
};

export const deleteAccount = async (req: Request, res: Response): Promise<void> => {
  const userObjectId = getUserObjectId(req);
  if (!userObjectId) return void res.status(401).json({ success: false, message: 'Authentication required' });
  const source = req.source === 'web' ? 'web' : 'mobile';
  await performAccountDeletion(userObjectId, source);
  res.status(200).json({ success: true, source: req.source, message: 'Account deleted successfully' });
};
