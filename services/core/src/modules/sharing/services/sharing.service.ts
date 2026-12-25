import crypto from 'node:crypto';
import { ObjectId } from '../../../database/object-id';
import { COLLECTIONS } from '../../../database/collections';
import { getNativeMongo } from '../../../database/adapters/native-mongo.adapter';
import { SharePermission } from '../../../database/schemas/common/sharing-permission.schema';
import {
  SHARE_EXPIRY_DEFAULT_DAYS,
  SHARE_EXPIRY_NEVER,
  SHARE_EXPIRY_PRESETS_DAYS,
  SHARE_MAX_RECIPIENTS,
  ShareRecipientStatus,
  ShareResourceType,
  ShareStatus,
  type ShareExpiryPresetDays,
} from '../../../database/schemas/sharing';
import { getUserRepository } from '../../auth/repositories/user.repository';
import { sendShareInviteEmail } from '../../auth/services/email.service';
import {
  assertCanShareWithRecipients,
  logProFreeShareConcentration,
} from '../../subscriptions/services/subscription.service';
import { SUBSCRIPTION_CONFIG } from '../../subscriptions/config/subscription.config';

const db = getNativeMongo();
const col = () => db.collection(COLLECTIONS.shareRecords);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const permissionLabel = (permission: string): 'View only' | 'Can edit' =>
  permission === SharePermission.Editor || permission === 'Editor' ? 'Can edit' : 'View only';

export const parsePermission = (raw: unknown): SharePermission => {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'editor' || value === 'can edit' || value === 'can-edit' || value === 'edit') {
    return SharePermission.Editor;
  }
  return SharePermission.Viewer;
};

/** True when the client sent a recognized Viewer/Editor value. */
export const isKnownSharePermission = (raw: unknown): boolean => {
  const value = String(raw || '')
    .trim()
    .toLowerCase();
  return (
    value === 'editor' ||
    value === 'can edit' ||
    value === 'can-edit' ||
    value === 'edit' ||
    value === 'viewer' ||
    value === 'view only' ||
    value === 'view-only' ||
    value === 'view'
  );
};

export type ShareExpiryChoice = ShareExpiryPresetDays | null;

const isNeverExpiryToken = (raw: unknown): boolean => {
  if (raw === null || raw === SHARE_EXPIRY_NEVER) return true;
  const token = String(raw ?? '')
    .trim()
    .toLowerCase();
  return token === 'never' || token === 'none' || token === '0';
};

/**
 * Resolve a share expiry choice.
 * - omitted / invalid → default 7 days (existing clients)
 * - 1, 2, 3, 7, 15, 30 → that many days
 * - null, 0, "never", or neverExpires=true → no expiry
 */
export const parseShareExpiry = (
  raw: unknown,
  neverExpiresRaw?: unknown,
): ShareExpiryChoice => {
  if (neverExpiresRaw === true || neverExpiresRaw === 'true' || neverExpiresRaw === 1) {
    return null;
  }
  if (raw === undefined || raw === '') return SHARE_EXPIRY_DEFAULT_DAYS;
  if (isNeverExpiryToken(raw)) return null;
  const n = Number(raw);
  if ((SHARE_EXPIRY_PRESETS_DAYS as readonly number[]).includes(n)) {
    return n as ShareExpiryPresetDays;
  }
  return SHARE_EXPIRY_DEFAULT_DAYS;
};

/**
 * Same tokens as parseShareExpiry, but unknown values are rejected instead of
 * falling back to 7. Used by update-access so a typo cannot silently shorten a share.
 */
export const parseShareExpiryStrict = (
  raw: unknown,
  neverExpiresRaw?: unknown,
): ShareExpiryChoice | undefined => {
  if (neverExpiresRaw === true || neverExpiresRaw === 'true' || neverExpiresRaw === 1) {
    return null;
  }
  if (raw === undefined) return undefined;
  if (isNeverExpiryToken(raw)) return null;
  const n = Number(raw);
  if ((SHARE_EXPIRY_PRESETS_DAYS as readonly number[]).includes(n)) {
    return n as ShareExpiryPresetDays;
  }
  return undefined;
};

export const parseExpiryDays = (raw: unknown): ShareExpiryPresetDays => {
  const parsed = parseShareExpiry(raw);
  return parsed ?? SHARE_EXPIRY_DEFAULT_DAYS;
};

export const expiresAtFromChoice = (choice: ShareExpiryChoice, now = new Date()): Date | null => {
  if (choice == null) return null;
  return new Date(now.getTime() + choice * 24 * 60 * 60 * 1000);
};

const isActiveRecipientStatus = (status: string) =>
  status === ShareRecipientStatus.Pending || status === ShareRecipientStatus.Active;

const countActiveRecipients = (recipients: Array<{ status?: string }>) =>
  recipients.filter((r) => isActiveRecipientStatus(String(r.status || ''))).length;

const shareWebBase = () =>
  (process.env.SHARE_WEB_BASE_URL || process.env.WEB_APP_URL || 'https://app.novasafe.io').replace(
    /\/$/,
    '',
  );

const accessUrlForToken = (token: string) => `${shareWebBase()}/share/access/${token}`;

const generateAccessToken = () => `ns_share_${crypto.randomBytes(18).toString('hex')}`;

const userFilter = (userId: string) => ({
  $or: [{ userId: new ObjectId(userId) }, { userId }],
});

const activeShareFilter = (extra: Record<string, unknown> = {}) => ({
  deleted: { $ne: true },
  ...extra,
});

const maybeMarkExpired = (doc: any): any => {
  if (!doc) return doc;
  if (
    doc.status === ShareStatus.Active &&
    doc.expiresAt &&
    new Date(doc.expiresAt).getTime() <= Date.now()
  ) {
    return { ...doc, status: ShareStatus.Expired };
  }
  return doc;
};

const toRecipientDto = (r: any) => ({
  id: r._id?.toString?.() || String(r._id || ''),
  email: r.email,
  userId: r.userId?.toString?.() || null,
  displayName: r.displayName || null,
  isNovaSafeUser: Boolean(r.isNovaSafeUser),
  status: r.status,
  invitedAt: r.invitedAt,
  acceptedAt: r.acceptedAt || null,
  revokedAt: r.revokedAt || null,
  suspendedAt: r.suspendedAt || null,
  lastAccessedAt: r.lastAccessedAt || null,
  hasWebLink: Boolean(r.accessToken) && !r.isNovaSafeUser,
});

const recipientStatusesForSummary = (shareStatus: string) => {
  const base = [
    ShareRecipientStatus.Pending,
    ShareRecipientStatus.Active,
    ShareRecipientStatus.Suspended,
  ];
  // Fully revoked shares must still expose recipient names in list/detail DTOs.
  if (shareStatus === ShareStatus.Revoked) {
    return [...base, ShareRecipientStatus.Revoked];
  }
  return base;
};

const toShareSummary = (doc: any) => {
  const share = maybeMarkExpired(doc);
  const recipients = Array.isArray(share.recipients) ? share.recipients : [];
  const allowed = recipientStatusesForSummary(String(share.status || ''));
  const visible = recipients.filter((r: any) => allowed.includes(r.status));
  const names = visible.map((r: any) => r.displayName || r.email).filter(Boolean);
  const preview = names.slice(0, 2);
  const overflow = Math.max(0, names.length - preview.length);
  return {
    id: share._id?.toString?.(),
    resourceId: share.resourceId?.toString?.(),
    itemName: share.itemName,
    resourceType: share.resourceType || ShareResourceType.VaultItem,
    permission: share.permission,
    permissionLabel: permissionLabel(share.permission),
    status: share.status,
    expiresAt: share.expiresAt || null,
    neverExpires: !share.expiresAt,
    lastAccessedAt: share.lastAccessedAt || null,
    recipientCount: share.recipientCount ?? recipients.length,
    activeRecipientCount: share.activeRecipientCount ?? countActiveRecipients(recipients),
    recipientPreview: preview,
    recipientOverflow: overflow,
    recipients: visible.map(toRecipientDto),
    senderName: share.senderName,
    senderEmail: share.senderEmail,
    createdAt: share.createdAt,
    updatedAt: share.updatedAt,
  };
};

const toShareDetail = (doc: any) => {
  const summary = toShareSummary(doc);
  return {
    ...summary,
    senderId: doc.senderId?.toString?.(),
    recipients: (doc.recipients || []).map(toRecipientDto),
    revokedAt: doc.revokedAt || null,
  };
};

const normalizeEmails = (emails: unknown): string[] => {
  if (!Array.isArray(emails)) return [];
  const cleaned = emails
    .map((e) => String(e || '').toLowerCase().trim())
    .filter((e) => EMAIL_RE.test(e));
  return Array.from(new Set(cleaned));
};

/** Exported for unit tests. */
export const normalizeEmailsForTest = (emails: unknown): string[] => normalizeEmails(emails);

export const ACCESS_REVOKED_ERROR = {
  code: 'ACCESS_REVOKED',
  message: 'This share has been revoked and is no longer accessible',
} as const;

const parseResourceType = (raw: unknown): ShareResourceType => {
  const v = String(raw || ShareResourceType.VaultItem).toLowerCase().trim();
  if (v === ShareResourceType.Card || v === 'card' || v === 'cards') {
    return ShareResourceType.Card;
  }
  if (
    v === ShareResourceType.Document ||
    v === 'document' ||
    v === 'documents' ||
    v === 'file' ||
    v === 'files'
  ) {
    return ShareResourceType.Document;
  }
  return ShareResourceType.VaultItem;
};

const isDeniedRecipientStatus = (status: unknown) => {
  const s = String(status || '').trim().toLowerCase();
  return (
    s === ShareRecipientStatus.Revoked ||
    s === ShareRecipientStatus.Suspended ||
    s === ShareRecipientStatus.Declined
  );
};

/**
 * Resolve active share access for a vault item (With me viewer/editor).
 * Returns owner userId so vault can load/update the underlying item.
 * Never grants access when the share or recipient is revoked/suspended.
 */
export type ShareAccessResult = {
  shareId: string;
  ownerUserId: string;
  permission: string;
  permissionLabel: string;
  recipientStatus: string;
  resourceType: ShareResourceType | string;
};

/**
 * Recipient access lookup for any shareable resource.
 * Pass [resourceType] when known so vault/card/document ids cannot collide.
 */
export const findShareAccessForResource = async (
  userId: string,
  userEmail: string,
  resourceId: string,
  mode: 'view' | 'edit' = 'view',
  resourceType?: ShareResourceType | string | null,
): Promise<ShareAccessResult | null> => {
  if (!ObjectId.isValid(resourceId) || !ObjectId.isValid(userId)) return null;
  const email = userEmail.toLowerCase().trim();
  const typeFilter =
    resourceType != null && String(resourceType).trim() !== ''
      ? { resourceType: parseResourceType(resourceType) }
      : {};
  const docs = await col()
    .find(
      activeShareFilter({
        resourceId: new ObjectId(resourceId),
        ...typeFilter,
        status: ShareStatus.Active,
        recipients: {
          $elemMatch: {
            $or: [{ userId: new ObjectId(userId) }, { email }],
            status: {
              $in:
                mode === 'edit'
                  ? [ShareRecipientStatus.Active]
                  : [ShareRecipientStatus.Pending, ShareRecipientStatus.Active],
            },
          },
        },
      }),
    )
    .sort({ createdAt: -1 })
    .limit(5)
    .toArray();

  for (const doc of docs) {
    if (doc.status !== ShareStatus.Active) continue;
    if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now()) continue;
    const mine = findMyRecipient(doc, userId, email);
    if (!mine) continue;
    if (isDeniedRecipientStatus(mine.status)) continue;
    if (mode === 'edit' && permissionLabel(doc.permission) !== 'Can edit') continue;
    if (mode === 'edit' && mine.status !== ShareRecipientStatus.Active) continue;
    return {
      shareId: doc._id.toString(),
      ownerUserId: doc.senderId?.toString?.() || '',
      permission: doc.permission as string,
      permissionLabel: permissionLabel(doc.permission),
      recipientStatus: String(mine.status || ''),
      resourceType: doc.resourceType || ShareResourceType.VaultItem,
    };
  }
  return null;
};

/** @deprecated Prefer findShareAccessForResource — kept for vault call sites. */
export const findShareAccessForItem = async (
  userId: string,
  userEmail: string,
  resourceId: string,
  mode: 'view' | 'edit' = 'view',
) => findShareAccessForResource(userId, userEmail, resourceId, mode, ShareResourceType.VaultItem);

/**
 * True when this user was a recipient of the item but access is revoked/suspended
 * (so vault can return ACCESS_REVOKED instead of a generic 404).
 */
export const hasRevokedShareAccessForResource = async (
  userId: string,
  userEmail: string,
  resourceId: string,
  resourceType?: ShareResourceType | string | null,
): Promise<boolean> => {
  if (!ObjectId.isValid(resourceId) || !ObjectId.isValid(userId)) return false;
  const email = userEmail.toLowerCase().trim();
  const typeFilter =
    resourceType != null && String(resourceType).trim() !== ''
      ? { resourceType: parseResourceType(resourceType) }
      : {};
  const docs = await col()
    .find(
      activeShareFilter({
        resourceId: new ObjectId(resourceId),
        ...typeFilter,
        recipients: {
          $elemMatch: {
            $or: [{ userId: new ObjectId(userId) }, { email }],
          },
        },
      }),
    )
    .sort({ createdAt: -1 })
    .limit(10)
    .toArray();

  for (const doc of docs) {
    const mine = findMyRecipient(doc, userId, email);
    if (!mine) continue;
    if (doc.status === ShareStatus.Revoked) return true;
    if (isDeniedRecipientStatus(mine.status)) return true;
  }
  return false;
};

/** @deprecated Prefer hasRevokedShareAccessForResource. */
export const hasRevokedShareAccessForItem = async (
  userId: string,
  userEmail: string,
  resourceId: string,
): Promise<boolean> =>
  hasRevokedShareAccessForResource(userId, userEmail, resourceId, ShareResourceType.VaultItem);

/**
 * Recipient-side gate for shareId routes (touch / open).
 */
export const assertRecipientShareAccess = async (
  shareId: string,
  userId: string,
  userEmail: string,
): Promise<
  | { ok: true; shareId: string }
  | { ok: false; error: { code: string; message: string } }
> => {
  if (!ObjectId.isValid(shareId)) {
    return { ok: false, error: { code: 'INVALID_SHARE', message: 'Invalid share id' } };
  }
  const email = userEmail.toLowerCase().trim();
  const doc = await col().findOne(activeShareFilter({ _id: new ObjectId(shareId) }));
  if (!doc) {
    return { ok: false, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  const mine = findMyRecipient(doc, userId, email);
  if (!mine) {
    return {
      ok: false,
      error: { code: 'NOT_A_RECIPIENT', message: 'You are not a recipient of this share' },
    };
  }
  if (doc.status === ShareStatus.Revoked || isDeniedRecipientStatus(mine.status)) {
    return { ok: false, error: { ...ACCESS_REVOKED_ERROR } };
  }
  const marked = maybeMarkExpired(doc);
  if (
    marked.status === ShareStatus.Expired ||
    (doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now())
  ) {
    return { ok: false, error: { code: 'SHARE_EXPIRED', message: 'This share has expired' } };
  }
  if (doc.status !== ShareStatus.Active) {
    return { ok: false, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  return { ok: true, shareId: doc._id.toString() };
};

/**
 * Soft-revoke every active share of a resource when the owner deletes it.
 * Best-effort — callers should not fail the delete if this throws.
 */
export const revokeSharesForDeletedResource = async (
  ownerId: string,
  resourceId: string,
  resourceTypeRaw?: unknown,
): Promise<void> => {
  if (!ObjectId.isValid(ownerId) || !ObjectId.isValid(resourceId)) return;
  const resourceType = parseResourceType(resourceTypeRaw);
  const now = new Date();
  const docs = await col()
    .find(
      activeShareFilter({
        senderId: new ObjectId(ownerId),
        resourceId: new ObjectId(resourceId),
        resourceType,
        status: ShareStatus.Active,
      }),
    )
    .toArray();
  for (const doc of docs) {
    const recipients = (doc.recipients || []).map((r: any) => ({
      ...r,
      status: ShareRecipientStatus.Revoked,
      revokedAt: r.revokedAt || now,
    }));
    await col().updateOne(
      { _id: doc._id },
      {
        $set: {
          recipients,
          status: ShareStatus.Revoked,
          revokedAt: now,
          activeRecipientCount: 0,
          updatedAt: now,
          updatedBy: new ObjectId(ownerId),
        },
      },
    );
  }
};

/** Look up the newest owned vault item by title (legacy /send without resourceId). */
export const findOwnedItemIdByTitle = async (userId: string, itemName: string) => {
  const title = String(itemName || '').trim();
  if (!title || !ObjectId.isValid(userId)) return null;
  const item = await db.collection(COLLECTIONS.vaultItems).findOne(
    {
      ...userFilter(userId),
      deleted: { $ne: true },
      deleted_at: null,
      title: { $regex: `^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
    },
    { sort: { updatedAt: -1 } },
  );
  return item?._id?.toString?.() || null;
};

export type ServiceError = { code: string; message: string };

export const resolveRecipients = async (
  emailsRaw: unknown,
  options?: { senderId?: string },
) => {
  const emails = normalizeEmails(emailsRaw);
  if (emails.length === 0) {
    return { ok: false as const, error: { code: 'INVALID_EMAILS', message: 'At least one valid email is required' } };
  }
  const maxRecipients = Math.min(
    SHARE_MAX_RECIPIENTS,
    SUBSCRIPTION_CONFIG.sharingLimits.maxRecipientsPerShare,
  );
  if (emails.length > maxRecipients) {
    return {
      ok: false as const,
      error: {
        code: 'TOO_MANY_RECIPIENTS',
        message: `You can share with at most ${maxRecipients} recipients`,
      },
    };
  }

  const users = getUserRepository();
  const resolved = await Promise.all(
    emails.map(async (email) => {
      const user = await users.findByEmail(email);
      if (user) {
        return {
          email,
          isNovaSafeUser: true,
          displayName: user.name || email.split('@')[0],
          userId: user._id.toString(),
          note: null as string | null,
        };
      }
      return {
        email,
        isNovaSafeUser: false,
        displayName: null as string | null,
        userId: null as string | null,
        note: 'User will receive a web link to access this item',
      };
    }),
  );

  if (options?.senderId) {
    const shareGate = await assertCanShareWithRecipients(
      options.senderId,
      resolved.map((r) => r.userId),
    );
    if (shareGate.ok === false) {
      return {
        ok: false as const,
        error: {
          code: shareGate.code || 'SHARE_NOT_ALLOWED',
          message: shareGate.message,
        },
      };
    }
  }

  return { ok: true as const, recipients: resolved };
};

const loadOwnedVaultItem = async (userId: string, resourceId: string) => {
  if (!ObjectId.isValid(resourceId)) return null;
  return db.findOne(COLLECTIONS.vaultItems, {
    _id: new ObjectId(resourceId),
    ...userFilter(userId),
    deleted: { $ne: true },
    deleted_at: null,
  });
};

const loadOwnedCard = async (userId: string, resourceId: string) => {
  if (!ObjectId.isValid(resourceId)) return null;
  return db.findOne(COLLECTIONS.cards, {
    _id: new ObjectId(resourceId),
    ...userFilter(userId),
    deleted: { $ne: true },
  });
};

const loadOwnedDocument = async (userId: string, resourceId: string) => {
  if (!ObjectId.isValid(resourceId)) return null;
  return db.findOne(COLLECTIONS.documents, {
    _id: new ObjectId(resourceId),
    ...userFilter(userId),
    deleted: { $ne: true },
  });
};

const buildRecipients = async (emails: string[]) => {
  const users = getUserRepository();
  const now = new Date();
  const recipients: Array<Record<string, unknown>> = [];
  for (const email of emails) {
    const user = await users.findByEmail(email);
    const isNovaSafeUser = Boolean(user);
    // Registered users must OMIT accessToken (not null). A unique sparse index on
    // recipients.accessToken treats explicit null as a value and breaks share create.
    recipients.push({
      _id: new ObjectId(),
      email,
      userId: user ? new ObjectId(user._id.toString()) : null,
      displayName: user?.name || null,
      isNovaSafeUser,
      ...(isNovaSafeUser ? {} : { accessToken: generateAccessToken() }),
      status: ShareRecipientStatus.Pending,
      invitedAt: now,
      acceptedAt: null,
      revokedAt: null,
      suspendedAt: null,
      lastAccessedAt: null,
    });
  }
  return recipients;
};

export const createShares = async (params: {
  senderId: string;
  senderEmail: string;
  senderName: string;
  resourceIds: string[];
  recipientEmails: string[];
  permissionRaw: unknown;
  expiresInDaysRaw: unknown;
  neverExpiresRaw?: unknown;
  source?: string;
  /** Defaults to vault_item; pass `card` to share NovaSafe Cards. */
  resourceTypeRaw?: unknown;
}) => {
  const resourceType = parseResourceType(params.resourceTypeRaw);
  const emails = normalizeEmails(params.recipientEmails);
  if (emails.length === 0) {
    return { ok: false as const, error: { code: 'INVALID_EMAILS', message: 'At least one valid email is required' } };
  }
  const maxRecipients = Math.min(
    SHARE_MAX_RECIPIENTS,
    SUBSCRIPTION_CONFIG.sharingLimits.maxRecipientsPerShare,
  );
  if (emails.length > maxRecipients) {
    return {
      ok: false as const,
      error: {
        code: 'TOO_MANY_RECIPIENTS',
        message: `You can share with at most ${maxRecipients} recipients`,
      },
    };
  }

  const resourceIds = Array.from(
    new Set(
      (params.resourceIds || [])
        .map((id) => String(id || '').trim())
        .filter((id) => ObjectId.isValid(id)),
    ),
  );
  if (resourceIds.length === 0) {
    return { ok: false as const, error: { code: 'INVALID_ITEM', message: 'At least one vault item is required' } };
  }

  const senderEmail = params.senderEmail.toLowerCase().trim();
  if (emails.includes(senderEmail)) {
    return {
      ok: false as const,
      error: { code: 'CANNOT_SHARE_WITH_SELF', message: 'You cannot share an item with yourself' },
    };
  }

  const recipients = await buildRecipients(emails);
  const shareGate = await assertCanShareWithRecipients(
    params.senderId,
    recipients.map((r) => (r.userId ? String(r.userId) : null)),
    { additionalItems: resourceIds.length },
  );
  if (shareGate.ok === false) {
    return {
      ok: false as const,
      error: {
        code: shareGate.code || 'SHARE_NOT_ALLOWED',
        message: shareGate.message,
      },
    };
  }

  const permission = parsePermission(params.permissionRaw);
  const expiresInDays = parseShareExpiry(params.expiresInDaysRaw, params.neverExpiresRaw);
  const now = new Date();
  const expiresAt = expiresAtFromChoice(expiresInDays, now);
  const created: any[] = [];

  for (const resourceId of resourceIds) {
    let itemName = 'Vault item';
    if (resourceType === ShareResourceType.Card) {
      const card = await loadOwnedCard(params.senderId, resourceId);
      if (!card) {
        return {
          ok: false as const,
          error: { code: 'ITEM_NOT_FOUND', message: 'Card not found or not owned by you' },
        };
      }
      itemName = String((card as { name?: string }).name || 'Card');
    } else if (resourceType === ShareResourceType.Document) {
      const doc = await loadOwnedDocument(params.senderId, resourceId);
      if (!doc) {
        return {
          ok: false as const,
          error: { code: 'ITEM_NOT_FOUND', message: 'Document not found or not owned by you' },
        };
      }
      itemName = String(
        (doc as { title?: string; originalFilename?: string }).title ||
          (doc as { originalFilename?: string }).originalFilename ||
          'Document',
      );
    } else {
      const item = await loadOwnedVaultItem(params.senderId, resourceId);
      if (!item) {
        return {
          ok: false as const,
          error: { code: 'ITEM_NOT_FOUND', message: 'Vault item not found or not owned by you' },
        };
      }
      itemName = String((item as { title?: string }).title || 'Vault item');
    }

    // Merge into an existing active share for the same resource, or reject pure duplicates.
    const existingShare = await col().findOne(
      activeShareFilter({
        senderId: new ObjectId(params.senderId),
        resourceId: new ObjectId(resourceId),
        resourceType,
        status: ShareStatus.Active,
      }),
    );
    const existingLive =
      existingShare &&
      !(
        existingShare.expiresAt &&
        new Date(existingShare.expiresAt).getTime() <= Date.now()
      )
        ? existingShare
        : null;

    if (existingLive) {
      const existingRecipients = Array.isArray(existingLive.recipients)
        ? [...existingLive.recipients]
        : [];
      const activeEmails = new Set(
        existingRecipients
          .filter(
            (r: any) =>
              r.status === ShareRecipientStatus.Pending ||
              r.status === ShareRecipientStatus.Active,
          )
          .map((r: any) => String(r.email || '').toLowerCase()),
      );
      const freshEmails = emails.filter((e) => !activeEmails.has(e));
      if (freshEmails.length === 0) {
        return {
          ok: false as const,
          error: {
            code: 'ALREADY_SHARED',
            message:
              'Already shared with this person. Revoke access first to share again.',
          },
        };
      }
      const appended = await buildRecipients(freshEmails);
      const nowMerge = new Date();
      const mergedRecipients = [...existingRecipients, ...appended];
      await col().updateOne(
        { _id: existingLive._id },
        {
          $set: {
            recipients: mergedRecipients,
            recipientCount: mergedRecipients.length,
            activeRecipientCount: countActiveRecipients(mergedRecipients),
            permission,
            expiresAt,
            itemName,
            updatedAt: nowMerge,
            updatedBy: new ObjectId(params.senderId),
          },
        },
      );
      const updated = await col().findOne({ _id: existingLive._id });
      const openInAppUrl = `${shareWebBase()}/shared`;
      await Promise.all(
        appended.map((recipient) => {
          const token =
            typeof recipient.accessToken === 'string' ? recipient.accessToken : undefined;
          const webLink = token ? accessUrlForToken(token) : undefined;
          return sendShareInviteEmail(
            String(recipient.email),
            String(existingLive.senderName || params.senderName || senderEmail),
            itemName,
            permissionLabel(permission),
            webLink,
            recipient.isNovaSafeUser ? openInAppUrl : undefined,
          );
        }),
      );
      created.push(toShareSummary(updated));
      continue;
    }

    const recipientsCopy = recipients.map((r) => {
      const isNovaSafeUser = Boolean(r.isNovaSafeUser);
      const { accessToken: _drop, ...rest } = r;
      const copy: {
        _id: ObjectId;
        email: string;
        userId: ObjectId | null;
        displayName: string | null;
        isNovaSafeUser: boolean;
        accessToken?: string;
        status: string;
        invitedAt: Date;
        acceptedAt: null;
        revokedAt: null;
        suspendedAt: null;
        lastAccessedAt: null;
      } = {
        ...(rest as Omit<typeof r, 'accessToken'>),
        _id: new ObjectId(),
        email: String(r.email),
        userId: (r.userId as ObjectId | null) ?? null,
        displayName: (r.displayName as string | null) ?? null,
        isNovaSafeUser,
        status: ShareRecipientStatus.Pending,
        invitedAt: (r.invitedAt as Date) || now,
        acceptedAt: null,
        revokedAt: null,
        suspendedAt: null,
        lastAccessedAt: null,
      };
      // Guests only: unique web-access token. Never persist null for registered users.
      if (!isNovaSafeUser) {
        copy.accessToken = generateAccessToken();
      }
      return copy;
    });

    const record = {
      resourceId: new ObjectId(resourceId),
      itemName,
      resourceType,
      senderId: new ObjectId(params.senderId),
      senderEmail,
      senderName: params.senderName || senderEmail || 'NovaSafe User',
      permission,
      recipients: recipientsCopy,
      status: ShareStatus.Active,
      expiresAt,
      lastAccessedAt: null,
      revokedAt: null,
      recipientCount: recipientsCopy.length,
      activeRecipientCount: recipientsCopy.length,
      source: params.source || 'mobile',
      createdBy: new ObjectId(params.senderId),
      updatedBy: new ObjectId(params.senderId),
      deleted: false,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      metadata: {},
    };

    const result = await col().insertOne(record);
    const saved = { ...record, _id: result.insertedId };

    // Email every recipient (guest = web link, registered = in-app Shared instructions).
    // sendShareInviteEmail never throws; run in parallel so one slow send doesn't serialize create.
    const openInAppUrl = `${shareWebBase()}/shared`;
    await Promise.all(
      recipientsCopy.map((recipient) => {
        const token = typeof recipient.accessToken === 'string' ? recipient.accessToken : undefined;
        const webLink = token ? accessUrlForToken(token) : undefined;
        return sendShareInviteEmail(
          String(recipient.email),
          record.senderName,
          itemName,
          permissionLabel(permission),
          webLink,
          recipient.isNovaSafeUser ? openInAppUrl : undefined,
        );
      }),
    );

    created.push(toShareSummary(saved));
  }

  void logProFreeShareConcentration(params.senderId);

  return {
    ok: true as const,
    message: 'Item shared securely',
    shares: created,
    expiresInDays,
    neverExpires: expiresInDays == null,
  };
};

const SENT_LIST_STATUSES_DEFAULT = [
  ShareStatus.Active,
  ShareStatus.Expired,
  ShareStatus.Revoked,
] as const;

const parseSentStatusFilter = (status?: string): string[] => {
  const raw = String(status || '')
    .trim()
    .toLowerCase();
  if (!raw || raw === 'all') return [...SENT_LIST_STATUSES_DEFAULT];
  if (raw === ShareStatus.Active) return [ShareStatus.Active];
  if (raw === ShareStatus.Expired) return [ShareStatus.Expired];
  if (raw === ShareStatus.Revoked) return [ShareStatus.Revoked];
  // Unknown value → default (include revoked) so clients never lose revoked rows by typo.
  return [...SENT_LIST_STATUSES_DEFAULT];
};

const groupSentSharesByResource = (docs: any[], revokedBucket: boolean) => {
  const byResource = new Map<string, any[]>();
  for (const doc of docs) {
    const key = doc.resourceId?.toString?.() || String(doc.resourceId);
    const list = byResource.get(key) || [];
    list.push(doc);
    byResource.set(key, list);
  }

  const grouped = [];
  for (const [, shares] of byResource) {
    const primary = shares[0];
    const allRecipients: any[] = [];
    const seen = new Set<string>();
    let lastAccessedAt: Date | null = primary.lastAccessedAt || null;
    let expiresAt: Date | null = primary.expiresAt || null;
    const allowedRecipientStatuses = recipientStatusesForSummary(
      revokedBucket ? ShareStatus.Revoked : String(primary.status || ''),
    );

    for (const share of shares) {
      for (const r of share.recipients || []) {
        const email = String(r.email || '').toLowerCase();
        if (!email || seen.has(email)) continue;
        if (!allowedRecipientStatuses.includes(r.status)) continue;
        seen.add(email);
        allRecipients.push(r);
      }
      if (share.lastAccessedAt && (!lastAccessedAt || share.lastAccessedAt > lastAccessedAt)) {
        lastAccessedAt = share.lastAccessedAt;
      }
      if (share.expiresAt && (!expiresAt || share.expiresAt > expiresAt)) {
        expiresAt = share.expiresAt;
      }
    }

    const names = allRecipients.map((r) => r.displayName || r.email).filter(Boolean);
    const preview = names.slice(0, 2);
    grouped.push({
      id: primary._id.toString(),
      shareIds: shares.map((s: any) => s._id.toString()),
      resourceId: primary.resourceId?.toString?.(),
      itemName: primary.itemName,
      resourceType: primary.resourceType || ShareResourceType.VaultItem,
      permission: primary.permission,
      permissionLabel: permissionLabel(primary.permission),
      status: revokedBucket ? ShareStatus.Revoked : primary.status,
      expiresAt,
      lastAccessedAt,
      recipientCount: allRecipients.length,
      activeRecipientCount: countActiveRecipients(allRecipients),
      recipientPreview: preview,
      recipientOverflow: Math.max(0, names.length - preview.length),
      recipients: allRecipients.map(toRecipientDto),
      createdAt: primary.createdAt,
      updatedAt: primary.updatedAt,
    });
  }
  return grouped;
};

/** Group sent shares by resourceId for By me cards (active/expired + revoked). */
export const listSentShares = async (
  senderId: string,
  options?: { status?: string },
) => {
  const statuses = parseSentStatusFilter(options?.status);
  const docs = await col()
    .find(
      activeShareFilter({
        senderId: new ObjectId(senderId),
        status: { $in: statuses },
      }),
    )
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();

  const activeOrExpired: any[] = [];
  const revoked: any[] = [];
  for (const doc of docs) {
    const marked = maybeMarkExpired(doc);
    if (marked.status === ShareStatus.Revoked) revoked.push(marked);
    else activeOrExpired.push(marked);
  }

  // Keep revoked cards separate so they don't merge into a newer active share of the same item.
  const grouped = [
    ...groupSentSharesByResource(activeOrExpired, false),
    ...groupSentSharesByResource(revoked, true),
  ];

  grouped.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return grouped;
};

export const listReceivedShares = async (userId: string, userEmail: string) => {
  const email = userEmail.toLowerCase().trim();
  // Include revoked so With me can show Active + Revoked sections (read-only badge).
  const docs = await col()
    .find(
      activeShareFilter({
        status: {
          $in: [ShareStatus.Active, ShareStatus.Expired, ShareStatus.Revoked],
        },
        recipients: {
          $elemMatch: {
            $or: [{ userId: new ObjectId(userId) }, { email }],
            status: {
              $in: [
                ShareRecipientStatus.Pending,
                ShareRecipientStatus.Active,
                ShareRecipientStatus.Suspended,
                ShareRecipientStatus.Revoked,
              ],
            },
          },
        },
      }),
    )
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();

  return docs
    .map(maybeMarkExpired)
    .map((doc: any) => {
      const mine = (doc.recipients || []).find(
        (r: any) =>
          r.userId?.toString?.() === userId || String(r.email || '').toLowerCase() === email,
      );
      if (!mine) return null;
      // Hide expired shares the recipient never accepted; keep revoked visible.
      if (
        doc.status === ShareStatus.Expired &&
        mine.status !== ShareRecipientStatus.Active &&
        mine.status !== ShareRecipientStatus.Revoked
      ) {
        return null;
      }
      // Decline is not shown in With me.
      if (mine.status === ShareRecipientStatus.Declined) return null;
      const recipientStatus = String(mine.status || '');
      const shareStatus =
        recipientStatus === ShareRecipientStatus.Revoked || doc.status === ShareStatus.Revoked
          ? ShareStatus.Revoked
          : doc.status;
      return {
        id: doc._id.toString(),
        resourceId: doc.resourceId?.toString?.(),
        itemName: doc.itemName,
        resourceType: doc.resourceType || ShareResourceType.VaultItem,
        permission: doc.permission,
        permissionLabel: permissionLabel(doc.permission),
        status: shareStatus,
        recipientStatus,
        expiresAt: doc.expiresAt || null,
        lastAccessedAt: mine.lastAccessedAt || doc.lastAccessedAt || null,
        senderName: doc.senderName || 'Someone',
        senderEmail: doc.senderEmail,
        createdAt: doc.createdAt,
        canEdit:
          permissionLabel(doc.permission) === 'Can edit' &&
          mine.status === ShareRecipientStatus.Active &&
          shareStatus === ShareStatus.Active,
      };
    })
    .filter(Boolean);
};

export const getShareDetail = async (shareId: string, userId: string) => {
  if (!ObjectId.isValid(shareId)) {
    return { ok: false as const, error: { code: 'INVALID_SHARE', message: 'Invalid share id' } };
  }
  const doc = await col().findOne(
    activeShareFilter({ _id: new ObjectId(shareId), senderId: new ObjectId(userId) }),
  );
  if (!doc) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  return { ok: true as const, share: toShareDetail(maybeMarkExpired(doc)) };
};

/**
 * Update permission and/or expiry on an existing share owned by the sender.
 * Does not add recipients and does not send invite email.
 */
export const updateShareAccess = async (params: {
  shareId: string;
  senderId: string;
  permissionRaw?: unknown;
  expiresInDaysRaw?: unknown;
  neverExpiresRaw?: unknown;
}) => {
  if (!ObjectId.isValid(params.shareId)) {
    return { ok: false as const, error: { code: 'INVALID_SHARE', message: 'Invalid share id' } };
  }
  const hasPermission = params.permissionRaw !== undefined && params.permissionRaw !== null;
  const hasExpiry =
    params.expiresInDaysRaw !== undefined ||
    params.neverExpiresRaw === true ||
    params.neverExpiresRaw === 'true' ||
    params.neverExpiresRaw === 1;
  if (!hasPermission && !hasExpiry) {
    return {
      ok: false as const,
      error: {
        code: 'INVALID_ACCESS_UPDATE',
        message: 'Provide a permission and/or expiry to update',
      },
    };
  }
  if (hasPermission && !isKnownSharePermission(params.permissionRaw)) {
    return {
      ok: false as const,
      error: { code: 'INVALID_PERMISSION', message: 'Permission must be Viewer or Editor' },
    };
  }
  const expiryChoice = hasExpiry
    ? parseShareExpiryStrict(params.expiresInDaysRaw, params.neverExpiresRaw)
    : undefined;
  if (hasExpiry && expiryChoice === undefined) {
    return {
      ok: false as const,
      error: {
        code: 'INVALID_EXPIRY',
        message: 'expiresInDays must be 1, 2, 3, 7, 15, 30, or 0 for never',
      },
    };
  }

  const doc = await col().findOne(
    activeShareFilter({
      _id: new ObjectId(params.shareId),
      senderId: new ObjectId(params.senderId),
    }),
  );
  if (!doc) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  if (doc.status === ShareStatus.Revoked) {
    return {
      ok: false as const,
      error: { code: 'SHARE_REVOKED', message: 'This share has been revoked' },
    };
  }
  const marked = maybeMarkExpired(doc);
  if (marked.status === ShareStatus.Expired) {
    return {
      ok: false as const,
      error: { code: 'SHARE_EXPIRED', message: 'This share has expired' },
    };
  }
  if (doc.status !== ShareStatus.Active) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }

  const now = new Date();
  const $set: Record<string, unknown> = {
    updatedAt: now,
    updatedBy: new ObjectId(params.senderId),
  };
  if (hasPermission) {
    $set.permission = parsePermission(params.permissionRaw);
  }
  if (hasExpiry) {
    $set.expiresAt = expiresAtFromChoice(expiryChoice ?? null, now);
    $set.status = ShareStatus.Active;
  }

  await col().updateOne({ _id: doc._id }, { $set });
  const updated = await col().findOne({ _id: doc._id });
  return { ok: true as const, share: toShareDetail(maybeMarkExpired(updated)) };
};

const findRecipientIndex = (recipients: any[], recipientKey: string) => {
  const key = String(recipientKey || '').trim().toLowerCase();
  return recipients.findIndex(
    (r) => r._id?.toString?.() === recipientKey || String(r.email || '').toLowerCase() === key,
  );
};

const persistRecipientMutation = async (
  shareId: string,
  senderId: string,
  recipientKey: string,
  mutate: (recipient: any) => void,
) => {
  if (!ObjectId.isValid(shareId)) {
    return { ok: false as const, error: { code: 'INVALID_SHARE', message: 'Invalid share id' } };
  }
  if (!String(recipientKey || '').trim()) {
    return {
      ok: false as const,
      error: { code: 'RECIPIENT_NOT_FOUND', message: 'Recipient id or email is required' },
    };
  }
  const doc = await col().findOne(
    activeShareFilter({ _id: new ObjectId(shareId), senderId: new ObjectId(senderId) }),
  );
  if (!doc) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  const recipients = [...(doc.recipients || [])];
  const idx = findRecipientIndex(recipients, recipientKey);
  if (idx < 0) {
    return { ok: false as const, error: { code: 'RECIPIENT_NOT_FOUND', message: 'Recipient not found' } };
  }
  mutate(recipients[idx]);
  const activeRecipientCount = countActiveRecipients(recipients);
  const now = new Date();
  await col().updateOne(
    { _id: doc._id },
    {
      $set: {
        recipients,
        activeRecipientCount,
        updatedAt: now,
        updatedBy: new ObjectId(senderId),
      },
    },
  );
  const updated = await col().findOne({ _id: doc._id });
  return { ok: true as const, share: toShareDetail(updated) };
};

export const revokeRecipient = async (shareId: string, senderId: string, recipientKey: string) =>
  persistRecipientMutation(shareId, senderId, recipientKey, (r) => {
    r.status = ShareRecipientStatus.Revoked;
    r.revokedAt = new Date();
    r.suspendedAt = null;
  });

export const suspendRecipient = async (shareId: string, senderId: string, recipientKey: string) =>
  persistRecipientMutation(shareId, senderId, recipientKey, (r) => {
    r.status = ShareRecipientStatus.Suspended;
    r.suspendedAt = new Date();
    r.revokedAt = new Date();
  });

export const unsuspendRecipient = async (shareId: string, senderId: string, recipientKey: string) =>
  persistRecipientMutation(shareId, senderId, recipientKey, (r) => {
    if (r.status === ShareRecipientStatus.Suspended) {
      r.status = ShareRecipientStatus.Active;
      r.suspendedAt = null;
      r.revokedAt = null;
    }
  });

export const revokeAllAccess = async (shareId: string, senderId: string) => {
  if (!ObjectId.isValid(shareId)) {
    return { ok: false as const, error: { code: 'INVALID_SHARE', message: 'Invalid share id' } };
  }
  const doc = await col().findOne(
    activeShareFilter({ _id: new ObjectId(shareId), senderId: new ObjectId(senderId) }),
  );
  if (!doc) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  const now = new Date();
  const recipients = (doc.recipients || []).map((r: any) => ({
    ...r,
    status: ShareRecipientStatus.Revoked,
    revokedAt: now,
    suspendedAt: null,
  }));
  await col().updateOne(
    { _id: doc._id },
    {
      $set: {
        recipients,
        status: ShareStatus.Revoked,
        revokedAt: now,
        activeRecipientCount: 0,
        updatedAt: now,
        updatedBy: new ObjectId(senderId),
      },
    },
  );
  const updated = await col().findOne({ _id: doc._id });
  return { ok: true as const, share: toShareDetail(updated) };
};

const findMyRecipient = (doc: any, userId: string, email: string) =>
  (doc.recipients || []).find(
    (r: any) =>
      r.userId?.toString?.() === userId || String(r.email || '').toLowerCase() === email.toLowerCase(),
  );

export const acceptShare = async (shareId: string, userId: string, userEmail: string) => {
  if (!ObjectId.isValid(shareId)) {
    return { ok: false as const, error: { code: 'INVALID_SHARE', message: 'Invalid share id' } };
  }
  const doc = await col().findOne(activeShareFilter({ _id: new ObjectId(shareId) }));
  if (!doc) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  if (doc.status === ShareStatus.Revoked) {
    return { ok: false as const, error: { ...ACCESS_REVOKED_ERROR } };
  }
  if (doc.status !== ShareStatus.Active) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now()) {
    return { ok: false as const, error: { code: 'SHARE_EXPIRED', message: 'This share has expired' } };
  }
  const recipients = [...(doc.recipients || [])];
  const idx = recipients.findIndex(
    (r) =>
      r.userId?.toString?.() === userId ||
      String(r.email || '').toLowerCase() === userEmail.toLowerCase(),
  );
  if (idx < 0) {
    return { ok: false as const, error: { code: 'NOT_A_RECIPIENT', message: 'You are not a recipient of this share' } };
  }
  if (isDeniedRecipientStatus(recipients[idx].status)) {
    return { ok: false as const, error: { ...ACCESS_REVOKED_ERROR } };
  }
  recipients[idx].status = ShareRecipientStatus.Active;
  recipients[idx].acceptedAt = new Date();
  recipients[idx].userId = recipients[idx].userId || new ObjectId(userId);
  recipients[idx].isNovaSafeUser = true;
  const now = new Date();
  await col().updateOne(
    { _id: doc._id },
    {
      $set: {
        recipients,
        activeRecipientCount: countActiveRecipients(recipients),
        updatedAt: now,
      },
    },
  );
  return { ok: true as const, message: 'Share accepted' };
};

export const declineShare = async (shareId: string, userId: string, userEmail: string) => {
  if (!ObjectId.isValid(shareId)) {
    return { ok: false as const, error: { code: 'INVALID_SHARE', message: 'Invalid share id' } };
  }
  const doc = await col().findOne(activeShareFilter({ _id: new ObjectId(shareId) }));
  if (!doc) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  const recipients = [...(doc.recipients || [])];
  const idx = recipients.findIndex(
    (r) =>
      r.userId?.toString?.() === userId ||
      String(r.email || '').toLowerCase() === userEmail.toLowerCase(),
  );
  if (idx < 0) {
    return { ok: false as const, error: { code: 'NOT_A_RECIPIENT', message: 'You are not a recipient of this share' } };
  }
  recipients[idx].status = ShareRecipientStatus.Declined;
  recipients[idx].revokedAt = new Date();
  const now = new Date();
  await col().updateOne(
    { _id: doc._id },
    {
      $set: {
        recipients,
        activeRecipientCount: countActiveRecipients(recipients),
        updatedAt: now,
      },
    },
  );
  return { ok: true as const, message: 'Share declined' };
};

/** Public / authenticated redeem of a non-user web link token. */
export const accessByToken = async (token: string) => {
  const accessToken = String(token || '').trim();
  if (!accessToken) {
    return { ok: false as const, error: { code: 'INVALID_TOKEN', message: 'Access token required' } };
  }
  // Look up without requiring Active so revoked shares return ACCESS_REVOKED (not INVALID_TOKEN).
  const doc = await col().findOne(
    activeShareFilter({
      'recipients.accessToken': accessToken,
    }),
  );
  if (!doc) {
    return { ok: false as const, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired access link' } };
  }
  if (doc.status === ShareStatus.Revoked) {
    return { ok: false as const, error: { ...ACCESS_REVOKED_ERROR } };
  }
  if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now()) {
    await col().updateOne({ _id: doc._id }, { $set: { status: ShareStatus.Expired, updatedAt: new Date() } });
    return { ok: false as const, error: { code: 'SHARE_EXPIRED', message: 'This share has expired' } };
  }
  if (doc.status !== ShareStatus.Active) {
    return { ok: false as const, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired access link' } };
  }
  const recipients = [...(doc.recipients || [])];
  const idx = recipients.findIndex((r) => r.accessToken === accessToken);
  if (idx < 0) {
    return { ok: false as const, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired access link' } };
  }
  const recipient = recipients[idx];
  if (isDeniedRecipientStatus(recipient.status)) {
    return { ok: false as const, error: { ...ACCESS_REVOKED_ERROR } };
  }

  const now = new Date();
  recipients[idx].lastAccessedAt = now;
  if (recipients[idx].status === ShareRecipientStatus.Pending) {
    recipients[idx].status = ShareRecipientStatus.Active;
    recipients[idx].acceptedAt = now;
  }
  await col().updateOne(
    { _id: doc._id },
    {
      $set: {
        recipients,
        lastAccessedAt: now,
        activeRecipientCount: countActiveRecipients(recipients),
        updatedAt: now,
      },
    },
  );

  return {
    ok: true as const,
    access: {
      shareId: doc._id.toString(),
      resourceId: doc.resourceId?.toString?.(),
      itemName: doc.itemName,
      permission: doc.permission,
      permissionLabel: permissionLabel(doc.permission),
      senderName: doc.senderName,
      senderEmail: doc.senderEmail,
      expiresAt: doc.expiresAt || null,
      recipientEmail: recipient.email,
      note: 'View this shared item via the secure NovaSafe web link.',
    },
  };
};

export const touchReceivedAccess = async (shareId: string, userId: string, userEmail: string) => {
  const gate = await assertRecipientShareAccess(shareId, userId, userEmail);
  if (gate.ok === false) {
    return { ok: false as const, error: gate.error };
  }
  const doc = await col().findOne(activeShareFilter({ _id: new ObjectId(shareId) }));
  if (!doc) {
    return { ok: false as const, error: { code: 'SHARE_NOT_FOUND', message: 'Share not found' } };
  }
  const recipients = [...(doc.recipients || [])];
  const mine = findMyRecipient({ recipients }, userId, userEmail);
  if (!mine) {
    return {
      ok: false as const,
      error: { code: 'NOT_A_RECIPIENT', message: 'You are not a recipient of this share' },
    };
  }
  const idx = findRecipientIndex(recipients, mine._id.toString());
  if (idx < 0) {
    return {
      ok: false as const,
      error: { code: 'NOT_A_RECIPIENT', message: 'You are not a recipient of this share' },
    };
  }
  const now = new Date();
  recipients[idx].lastAccessedAt = now;
  await col().updateOne(
    { _id: doc._id },
    { $set: { recipients, lastAccessedAt: now, updatedAt: now } },
  );
  return { ok: true as const };
};
