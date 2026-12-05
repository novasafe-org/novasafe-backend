import bcrypt from 'bcryptjs';
import { COLLECTIONS } from '../../../database/collections';
import { ObjectId } from '../../../database/object-id';
import { getNativeMongo } from '../../../database/adapters/native-mongo.adapter';
import { AppError } from '../../../shared/errors';
import { getSessionRepository } from '../../auth/repositories/session.repository';

const db = getNativeMongo();

/** How long a verified re-auth unlocks export/import (ms). */
export const SENSITIVE_REAUTH_TTL_MS = 5 * 60 * 1000;

/**
 * Verifies master password (when configured) and stamps the current session
 * so export/import can proceed for a short window without re-prompting each call.
 *
 * OAuth-only accounts without a login password: require `confirmSensitiveAction: true`
 * (client must have completed local biometric / OS unlock). Prefer setting a vault
 * password for stronger server-side proof.
 */
export const assertSensitiveReauth = async (input: {
  userObjectId: ObjectId;
  tokenId?: string | null;
  masterPassword?: unknown;
  confirmSensitiveAction?: unknown;
}): Promise<void> => {
  const user = await db.findOne(COLLECTIONS.vaultUsers, {
    _id: input.userObjectId,
    deleted: { $ne: true },
  });
  if (!user) {
    throw new AppError('User not found', 404, 'USER_NOT_FOUND');
  }

  const hasPassword = Boolean(user.passwordHash);
  const password = String(input.masterPassword ?? '').trim();
  const confirmed = input.confirmSensitiveAction === true || input.confirmSensitiveAction === 'true';

  // Fresh stamp already on this session?
  if (input.tokenId) {
    const session = await getSessionRepository().findActiveByTokenId(input.tokenId);
    const until = session?.sensitiveActionUntil
      ? new Date(session.sensitiveActionUntil).getTime()
      : 0;
    if (until > Date.now()) {
      return;
    }
  }

  if (hasPassword) {
    if (!password) {
      throw new AppError(
        'Re-authenticate with your master password to export or import.',
        403,
        'REAUTH_REQUIRED',
      );
    }
    const valid = await bcrypt.compare(password, String(user.passwordHash));
    if (!valid) {
      throw new AppError('Invalid master password', 400, 'INVALID_MASTER_PASSWORD');
    }
  } else if (!confirmed) {
    throw new AppError(
      'Confirm this sensitive action on-device (biometric or passcode), then retry with confirmSensitiveAction=true.',
      403,
      'REAUTH_REQUIRED',
    );
  }

  if (input.tokenId) {
    await getSessionRepository().markSensitiveAction(input.tokenId, SENSITIVE_REAUTH_TTL_MS);
  }
};

/** Called from verifyMasterPassword so subsequent export/import within TTL succeed. */
export const stampSensitiveReauthFromPasswordVerify = async (
  tokenId: string | null | undefined,
): Promise<void> => {
  if (!tokenId) return;
  await getSessionRepository().markSensitiveAction(tokenId, SENSITIVE_REAUTH_TTL_MS);
};
