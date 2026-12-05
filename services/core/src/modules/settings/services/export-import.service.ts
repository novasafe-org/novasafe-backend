import { createHash } from 'crypto';
import { ObjectId } from '../../../database/object-id';
import { COLLECTIONS } from '../../../database/collections';
import { getNativeMongo } from '../../../database/adapters/native-mongo.adapter';
import { decryptPayload } from '../../../shared/crypto';
import { AppError } from '../../../shared/errors';
import {
  bumpVaultDataRevision,
  createItem,
  listItems,
  updateItemById,
} from '../../vault/services/vault-items.service';
import {
  createCard,
  listCards,
  updateCard,
  type CardResponse,
} from '../../cards/services/cards.service';
import { listDocuments, type DocumentResponse } from '../../documents/services/documents.service';
import {
  CSV_FIELD_LIMITS,
  CSV_IMPORT_MAX_ROWS,
  IMPORTABLE_TYPES,
  NOVASAFE_CSV_COLUMNS,
  NOVASAFE_CSV_VERSION,
  VAULT_ITEM_TYPES,
  buildSampleCsv,
  normalizeImportType,
  parseDuplicateMode,
  rowsToCsv,
  type DuplicateHandlingMode,
  type ImportRowType,
  type NovaSafeCsvColumn,
} from './csv-format';

const db = getNativeMongo();
const HISTORY_LIMIT = 30;

export type ExportScope = {
  items: boolean;
  cards: boolean;
  documents: boolean;
};

export type ExportAuditInput = {
  format?: unknown;
  itemCount?: unknown;
  version?: unknown;
  checksum?: unknown;
  fileName?: unknown;
  source?: string;
  include?: unknown;
  generate?: unknown;
};

export type ExportHistoryRecord = {
  id: string;
  format: string;
  status: string;
  itemCount: number;
  fileName: string;
  version: string;
  checksum: string | null;
  clientBuilt: boolean;
  hasDownloadablePayload: boolean;
  includeItems: boolean;
  includeCards: boolean;
  includeDocuments: boolean;
  createdAt: Date | string | null;
};

export type ImportCsvRow = Partial<Record<NovaSafeCsvColumn, string>> & {
  favorite?: string | boolean;
};

const normalizeValue = (v: unknown): string => String(v ?? '').trim();

const parseFavorite = (raw: unknown): boolean => {
  if (typeof raw === 'boolean') return raw;
  const v = normalizeValue(raw).toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
};

const parseCustomFields = (raw: unknown): Array<{
  field_label: string;
  field_type: string;
  field_value: string;
  is_sensitive?: boolean;
}> => {
  const text = normalizeValue(raw);
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((field: any) => ({
        field_label: String(field?.field_label || field?.label || field?.key || '').trim(),
        field_type: String(field?.field_type || field?.type || 'TEXT'),
        field_value: String(field?.field_value ?? field?.value ?? ''),
        is_sensitive: field?.is_sensitive === true || field?.isSensitive === true,
      }))
      .filter((field) => field.field_label)
      .slice(0, 50);
  } catch {
    return [];
  }
};

const vaultDuplicateKey = (row: {
  title?: string;
  type?: string;
  username?: string;
  website?: string;
}): string =>
  [
    normalizeValue(row.title).toLowerCase(),
    normalizeValue(row.type || 'login').toLowerCase(),
    normalizeValue(row.username).toLowerCase(),
    normalizeValue(row.website).toLowerCase(),
  ].join('|');

const cardDuplicateKey = (row: {
  title?: string;
  card_number?: string;
  card_type?: string;
}): string => {
  const pan = normalizeValue(row.card_number).replace(/\D/g, '');
  const last4 = pan.length >= 4 ? pan.slice(-4) : '';
  return [
    normalizeValue(row.title).toLowerCase(),
    last4,
    normalizeValue(row.card_type || 'credit').toLowerCase(),
  ].join('|');
};

const documentDuplicateKey = (row: {
  title?: string;
  document_checksum?: string;
  document_mime?: string;
}): string =>
  [
    normalizeValue(row.title).toLowerCase(),
    normalizeValue(row.document_checksum).toLowerCase(),
    normalizeValue(row.document_mime).toLowerCase(),
  ].join('|');

const sanitizeFileName = (raw: unknown, fallback: string): string => {
  const name = normalizeValue(raw).replace(/[\\/:*?"<>|]+/g, '_');
  if (!name) return fallback;
  return name.length > 180 ? `${name.slice(0, 176)}.csv` : name;
};

const normalizeChecksum = (raw: unknown): string | null => {
  const value = normalizeValue(raw);
  if (!value) return null;
  return value.length > 128 ? value.slice(0, 128) : value;
};

const parseScope = (raw: unknown): ExportScope => {
  if (!raw) return { items: true, cards: true, documents: true };
  if (Array.isArray(raw)) {
    const set = new Set(raw.map((v) => String(v).toLowerCase()));
    if (set.size === 0) return { items: true, cards: true, documents: true };
    return {
      items: set.has('items') || set.has('logins') || set.has('vault') || set.has('all'),
      cards: set.has('cards') || set.has('all'),
      documents: set.has('documents') || set.has('docs') || set.has('all'),
    };
  }
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    return {
      items: o.items !== false,
      cards: o.cards !== false,
      documents: o.documents !== false,
    };
  }
  return { items: true, cards: true, documents: true };
};

export const scrubLegacyExportPayloads = async (userObjectId: ObjectId): Promise<void> => {
  try {
    await db.getDb().collection(COLLECTIONS.exportHistory).updateMany(
      { userId: userObjectId, payload: { $exists: true, $ne: null } },
      { $unset: { payload: '' }, $set: { clientBuilt: true } },
    );
  } catch {
    // Non-fatal
  }
};

const emptyCsvRow = (): Record<NovaSafeCsvColumn, string> => {
  const row = {} as Record<NovaSafeCsvColumn, string>;
  for (const col of NOVASAFE_CSV_COLUMNS) row[col] = '';
  return row;
};

const vaultItemToCsvRow = (item: any): Record<string, string> => {
  const row = emptyCsvRow();
  const type = String(item.type || item.category || 'login').toLowerCase();
  row.title = String(item.title || '');
  row.type = VAULT_ITEM_TYPES.has(type as ImportRowType) ? type : 'login';
  row.username = String(item.username || '');
  row.password = String(item.password || '');
  row.website = String(item.url || item.website || '');
  row.notes = String(item.notes || '');
  row.category = String(item.category || row.type);
  row.favorite = item.isFavorite || (Array.isArray(item.tags) && item.tags.includes('favorite'))
    ? 'true'
    : 'false';
  row.created_at = item.createdAt ? new Date(item.createdAt).toISOString() : '';
  row.updated_at = item.updatedAt ? new Date(item.updatedAt).toISOString() : '';
  const custom = Array.isArray(item.custom_fields) ? item.custom_fields : [];
  row.custom_fields_json = custom.length ? JSON.stringify(custom) : '';
  return row;
};

const cardToCsvRow = (card: CardResponse): Record<string, string> => {
  const row = emptyCsvRow();
  row.title = card.name || 'Card';
  row.type = 'card';
  row.notes = card.notes || '';
  row.category = 'card';
  row.favorite = card.isFavorite ? 'true' : 'false';
  row.created_at = card.createdAt || '';
  row.updated_at = card.updatedAt || '';
  row.card_number = card.cardNumber || '';
  row.card_holder = card.holderName || '';
  row.card_expiry_month = card.expiryMonth || '';
  row.card_expiry_year = card.expiryYear || '';
  row.card_cvv = card.cvv || '';
  row.card_brand = card.brand || '';
  row.card_color = card.color || '';
  row.card_type = card.cardType || 'credit';
  return row;
};

const documentToCsvRow = (doc: DocumentResponse): Record<string, string> => {
  const row = emptyCsvRow();
  row.title = doc.title || 'Document';
  row.type = 'document';
  row.category = 'document';
  row.favorite = 'false';
  row.notes = 'Document metadata only — file bytes are not included in CSV.';
  row.created_at = doc.createdAt || '';
  row.updated_at = doc.updatedAt || '';
  row.document_mime = doc.mimeType || '';
  row.document_size = String(doc.sizeBytes || 0);
  row.document_checksum = doc.checksum || '';
  row.document_id = doc.id || '';
  return row;
};

/**
 * Builds a full CSV v2 string from vault items + cards + document metadata.
 * Secrets are decrypted for this response only — never written to export history.
 */
export const generateVaultCsv = async (
  userId: string,
  scope: ExportScope = { items: true, cards: true, documents: true },
): Promise<{ csv: string; itemCount: number; counts: Record<string, number> }> => {
  const rows: Array<Record<string, string>> = [];
  const counts = { items: 0, cards: 0, documents: 0 };

  if (scope.items) {
    const { items } = await listItems(userId, 1, 5000);
    for (const item of items as any[]) {
      // listItems may omit secrets — fetch reveal path via decrypt on each listed shape.
      const decrypted = item.password != null || item.username != null
        ? item
        : { ...item, ...(decryptPayload(item) || {}) };
      // Prefer fields already revealed by list/detail formatters.
      rows.push(
        vaultItemToCsvRow({
          ...decrypted,
          password: item.password ?? decrypted.password ?? '',
          username: item.username ?? decrypted.username ?? '',
          url: item.url ?? decrypted.url ?? '',
          notes: item.notes ?? decrypted.notes ?? '',
          custom_fields: item.custom_fields ?? decrypted.custom_fields ?? [],
        }),
      );
      counts.items += 1;
    }
  }

  if (scope.cards) {
    const cards = await listCards(userId);
    for (const card of cards) {
      rows.push(cardToCsvRow(card));
      counts.cards += 1;
    }
  }

  if (scope.documents) {
    // Paginate documents (service caps at 200 per call).
    let page = await listDocuments(userId, { limit: 200 });
    for (const doc of page) {
      rows.push(documentToCsvRow(doc));
      counts.documents += 1;
    }
    // Best-effort: if exactly 200, note that export may be truncated.
    if (page.length >= 200) {
      // Soft cap documented in response counts; avoid unbounded loops.
    }
  }

  return {
    csv: rowsToCsv(rows),
    itemCount: rows.length,
    counts,
  };
};

export const recordExportAudit = async (
  userObjectId: ObjectId,
  input: ExportAuditInput,
  generated?: { itemCount: number; checksum?: string | null; scope: ExportScope },
): Promise<ExportHistoryRecord> => {
  const now = new Date();
  const format = String(input.format || 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
  const version = normalizeValue(input.version) || NOVASAFE_CSV_VERSION;
  const scope = generated?.scope ?? parseScope(input.include);

  let itemCount = generated?.itemCount ?? Number(input.itemCount);
  if (!Number.isFinite(itemCount) || itemCount < 0) {
    itemCount = 0;
  }
  itemCount = Math.min(Math.floor(itemCount), 50_000);

  const fileName = sanitizeFileName(
    input.fileName,
    `novasafe-export-${now.getTime()}.${format}`,
  );
  const checksum = generated?.checksum ?? normalizeChecksum(input.checksum);

  await scrubLegacyExportPayloads(userObjectId);

  const record = {
    userId: userObjectId,
    format,
    status: 'completed',
    itemCount,
    fileName,
    version,
    checksum,
    clientBuilt: !generated,
    includeItems: scope.items,
    includeCards: scope.cards,
    includeDocuments: scope.documents,
    payload: null,
    createdAt: now,
    source: input.source || 'mobile',
  };

  const insert = await db.insertOne(COLLECTIONS.exportHistory, record);

  try {
    const extras = await db.findMany(
      COLLECTIONS.exportHistory,
      { userId: userObjectId },
      { sort: { createdAt: -1 }, limit: HISTORY_LIMIT + 20 },
    );
    if (extras.length > HISTORY_LIMIT) {
      const dropIds = extras.slice(HISTORY_LIMIT).map((r: any) => r._id).filter(Boolean);
      if (dropIds.length) {
        await db.getDb().collection(COLLECTIONS.exportHistory).deleteMany({
          _id: { $in: dropIds },
          userId: userObjectId,
        });
      }
    }
  } catch {
    // Non-fatal
  }

  return {
    id: String(insert.insertedId),
    format,
    status: 'completed',
    itemCount,
    fileName,
    version,
    checksum,
    clientBuilt: !generated,
    hasDownloadablePayload: false,
    includeItems: scope.items,
    includeCards: scope.cards,
    includeDocuments: scope.documents,
    createdAt: now,
  };
};

export const listExportHistory = async (
  userObjectId: ObjectId,
): Promise<ExportHistoryRecord[]> => {
  const records = await db.findMany(
    COLLECTIONS.exportHistory,
    { userId: userObjectId },
    { sort: { createdAt: -1 }, limit: HISTORY_LIMIT },
  );
  return records.map((r: any) => ({
    id: r._id?.toString?.() ?? String(r.id || ''),
    format: String(r.format || 'csv'),
    status: String(r.status || 'completed'),
    itemCount: Number(r.itemCount || 0),
    fileName: String(r.fileName || 'novasafe-export.csv'),
    version: String(r.version || NOVASAFE_CSV_VERSION),
    checksum: r.checksum ? String(r.checksum) : null,
    clientBuilt: r.clientBuilt !== false || !r.payload,
    hasDownloadablePayload: Boolean(r.payload),
    includeItems: r.includeItems !== false,
    includeCards: r.includeCards !== false,
    includeDocuments: r.includeDocuments !== false,
    createdAt: r.createdAt || null,
  }));
};

export const deleteExportHistory = async (
  userObjectId: ObjectId,
  exportId: string,
): Promise<boolean> => {
  if (!ObjectId.isValid(exportId)) {
    throw new AppError('Invalid export id', 400, 'INVALID_EXPORT_ID');
  }
  const result = await db.getDb().collection(COLLECTIONS.exportHistory).deleteOne({
    _id: new ObjectId(exportId),
    userId: userObjectId,
  } as Record<string, unknown>);
  return Boolean(result.deletedCount);
};

export const downloadLegacyExportPayload = async (
  userObjectId: ObjectId,
  exportId: string,
): Promise<{ buffer: Buffer; fileName: string; contentType: string }> => {
  if (!ObjectId.isValid(exportId)) {
    throw new AppError('Invalid export id', 400, 'INVALID_EXPORT_ID');
  }
  const record = await db.findOne(COLLECTIONS.exportHistory, {
    _id: new ObjectId(exportId),
    userId: userObjectId,
  });
  if (!record) {
    throw new AppError('Export history not found', 404, 'EXPORT_NOT_FOUND');
  }
  if (!record.payload) {
    throw new AppError(
      'This export was built on the device or returned inline and is not stored on the server.',
      410,
      'EXPORT_CLIENT_BUILT',
    );
  }
  const buffer = Buffer.from(String(record.payload), 'base64');
  const fileName = String(record.fileName || `novasafe-export-${exportId}.csv`);
  const contentType =
    String(record.format || 'csv').toLowerCase() === 'json'
      ? 'application/json; charset=utf-8'
      : 'text/csv; charset=utf-8';
  return { buffer, fileName, contentType };
};

export const getSampleCsv = (): { fileName: string; csv: string; version: string } => ({
  fileName: 'novasafe-import-sample.csv',
  csv: buildSampleCsv(),
  version: NOVASAFE_CSV_VERSION,
});

type NormalizedImportRow = {
  type: ImportRowType;
  title: string;
  password: string;
  username: string;
  website: string;
  notes: string;
  category: string;
  isFavorite: boolean;
  custom_fields: ReturnType<typeof parseCustomFields>;
  card_number: string;
  card_holder: string;
  card_expiry_month: string;
  card_expiry_year: string;
  card_cvv: string;
  card_brand: string;
  card_color: string;
  card_type: string;
  document_mime: string;
  document_size: string;
  document_checksum: string;
  document_id: string;
  importable: boolean;
  skipReason?: string;
};

const validateAndNormalizeRow = (
  row: ImportCsvRow,
): { ok: true; normalized: NormalizedImportRow } | { ok: false; message: string } => {
  const type = normalizeImportType(row.type);
  if (!type) {
    return { ok: false, message: `unsupported type: ${normalizeValue(row.type)}` };
  }

  // Enforce field length limits before truncating (reject oversize).
  for (const col of NOVASAFE_CSV_COLUMNS) {
    const raw = normalizeValue((row as any)[col]);
    const max = CSV_FIELD_LIMITS[col];
    if (raw.length > max) {
      return { ok: false, message: `${col} exceeds ${max} characters` };
    }
  }

  const title = normalizeValue(row.title);
  if (!title) return { ok: false, message: 'title is required' };

  const password = normalizeValue(row.password);
  if (VAULT_ITEM_TYPES.has(type) && type !== 'note' && !password) {
    return { ok: false, message: 'password is required for this type' };
  }
  if (type === 'card') {
    const pan = normalizeValue(row.card_number).replace(/\D/g, '');
    if (!pan && !password) {
      // Allow card without PAN (name-only) but warn via importable still true.
    }
  }

  let importable = IMPORTABLE_TYPES.has(type);
  let skipReason: string | undefined;
  if (type === 'document') {
    importable = false;
    skipReason =
      'Document file bytes cannot be imported from CSV. Re-upload the file in Documents.';
  }

  return {
    ok: true,
    normalized: {
      type,
      title,
      password,
      username: normalizeValue(row.username),
      website: normalizeValue(row.website),
      notes: normalizeValue(row.notes),
      category: normalizeValue(row.category) || type,
      isFavorite: parseFavorite(row.favorite),
      custom_fields: parseCustomFields(row.custom_fields_json),
      card_number: normalizeValue(row.card_number),
      card_holder: normalizeValue(row.card_holder),
      card_expiry_month: normalizeValue(row.card_expiry_month),
      card_expiry_year: normalizeValue(row.card_expiry_year),
      card_cvv: normalizeValue(row.card_cvv),
      card_brand: normalizeValue(row.card_brand),
      card_color: normalizeValue(row.card_color),
      card_type: normalizeValue(row.card_type) || 'credit',
      document_mime: normalizeValue(row.document_mime),
      document_size: normalizeValue(row.document_size),
      document_checksum: normalizeValue(row.document_checksum),
      document_id: normalizeValue(row.document_id),
      importable,
      skipReason,
    },
  };
};

export type ImportPreviewRow = {
  index: number;
  type: ImportRowType;
  title: string;
  importable: boolean;
  duplicate: boolean;
  duplicateWithId?: string;
  skipReason?: string;
  issue?: string;
};

export type ImportPreviewResult = {
  summary: {
    totalRows: number;
    validRows: number;
    invalidRows: number;
    duplicates: number;
    importableRows: number;
    skippedDocuments: number;
    byType: Record<string, number>;
  };
  rows: ImportPreviewRow[];
  errors: Array<{ index: number; message: string }>;
};

export const previewCsvRows = async (
  userId: string,
  rowsRaw: unknown,
): Promise<ImportPreviewResult> => {
  if (!Array.isArray(rowsRaw) || rowsRaw.length === 0) {
    throw new AppError('rows are required', 400, 'IMPORT_ROWS_REQUIRED');
  }
  if (rowsRaw.length > CSV_IMPORT_MAX_ROWS) {
    throw new AppError(
      `Import limited to ${CSV_IMPORT_MAX_ROWS} rows per request`,
      400,
      'IMPORT_TOO_LARGE',
    );
  }

  const rows = rowsRaw as ImportCsvRow[];
  const { items } = await listItems(userId, 1, 5000);
  const cards = await listCards(userId);

  const vaultKeys = new Map<string, string>();
  items.forEach((item: any) => {
    vaultKeys.set(
      vaultDuplicateKey({
        title: item.title,
        type: item.type || item.category || 'login',
        username: item.username,
        website: item.url,
      }),
      String(item.id || item._id),
    );
  });

  const cardKeys = new Map<string, string>();
  cards.forEach((card) => {
    cardKeys.set(
      cardDuplicateKey({
        title: card.name,
        card_number: card.cardNumber || card.last4 || '',
        card_type: card.cardType,
      }),
      card.id,
    );
  });

  const previewRows: ImportPreviewRow[] = [];
  const errors: Array<{ index: number; message: string }> = [];
  const byType: Record<string, number> = {};
  let validRows = 0;
  let invalidRows = 0;
  let duplicates = 0;
  let importableRows = 0;
  let skippedDocuments = 0;

  for (let index = 0; index < rows.length; index += 1) {
    const validated = validateAndNormalizeRow(rows[index] || {});
    if (validated.ok === false) {
      invalidRows += 1;
      if (errors.length < 40) errors.push({ index, message: validated.message });
      previewRows.push({
        index,
        type: 'login',
        title: normalizeValue(rows[index]?.title) || '(invalid)',
        importable: false,
        duplicate: false,
        issue: validated.message,
      });
      continue;
    }

    const { normalized } = validated;
    byType[normalized.type] = (byType[normalized.type] || 0) + 1;
    validRows += 1;

    let duplicate = false;
    let duplicateWithId: string | undefined;
    if (VAULT_ITEM_TYPES.has(normalized.type)) {
      const key = vaultDuplicateKey({
        title: normalized.title,
        type: normalized.type,
        username: normalized.username,
        website: normalized.website,
      });
      duplicateWithId = vaultKeys.get(key);
      duplicate = Boolean(duplicateWithId);
    } else if (normalized.type === 'card') {
      const key = cardDuplicateKey({
        title: normalized.title,
        card_number: normalized.card_number,
        card_type: normalized.card_type,
      });
      duplicateWithId = cardKeys.get(key);
      duplicate = Boolean(duplicateWithId);
    }

    if (duplicate) duplicates += 1;
    if (normalized.type === 'document') skippedDocuments += 1;
    if (normalized.importable) importableRows += 1;

    previewRows.push({
      index,
      type: normalized.type,
      title: normalized.title,
      importable: normalized.importable,
      duplicate,
      duplicateWithId,
      skipReason: normalized.skipReason,
    });
  }

  return {
    summary: {
      totalRows: rows.length,
      validRows,
      invalidRows,
      duplicates,
      importableRows,
      skippedDocuments,
      byType,
    },
    rows: previewRows,
    errors,
  };
};

export type ImportCsvResult = {
  summary: {
    totalRows: number;
    imported: number;
    updated: number;
    skipped: number;
    invalid: number;
    duplicates: number;
    documentsSkipped: number;
    duplicateMode: DuplicateHandlingMode;
    byType: Record<string, number>;
  };
  errors: Array<{ index: number; message: string }>;
};

export const importCsvRows = async (
  userId: string,
  rowsRaw: unknown,
  duplicateModeRaw: unknown,
): Promise<ImportCsvResult> => {
  if (!Array.isArray(rowsRaw) || rowsRaw.length === 0) {
    throw new AppError('rows are required', 400, 'IMPORT_ROWS_REQUIRED');
  }
  if (rowsRaw.length > CSV_IMPORT_MAX_ROWS) {
    throw new AppError(
      `Import limited to ${CSV_IMPORT_MAX_ROWS} rows per request`,
      400,
      'IMPORT_TOO_LARGE',
    );
  }

  const duplicateMode = parseDuplicateMode(duplicateModeRaw);
  const rows = rowsRaw as ImportCsvRow[];

  const { items } = await listItems(userId, 1, 5000);
  const cards = await listCards(userId);

  const vaultByKey = new Map<string, any>();
  items.forEach((item: any) => {
    vaultByKey.set(
      vaultDuplicateKey({
        title: item.title,
        type: item.type || item.category || 'login',
        username: item.username,
        website: item.url,
      }),
      item,
    );
  });

  const cardByKey = new Map<string, CardResponse>();
  cards.forEach((card) => {
    cardByKey.set(
      cardDuplicateKey({
        title: card.name,
        card_number: card.cardNumber || card.last4 || '',
        card_type: card.cardType,
      }),
      card,
    );
  });

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let invalid = 0;
  let duplicates = 0;
  let documentsSkipped = 0;
  const byType: Record<string, number> = {};
  const errors: Array<{ index: number; message: string }> = [];

  for (let index = 0; index < rows.length; index += 1) {
    const validated = validateAndNormalizeRow(rows[index] || {});
    if (validated.ok === false) {
      invalid += 1;
      if (errors.length < 40) errors.push({ index, message: validated.message });
      continue;
    }

    const { normalized } = validated;
    byType[normalized.type] = (byType[normalized.type] || 0) + 1;

    if (!normalized.importable) {
      documentsSkipped += 1;
      skipped += 1;
      if (errors.length < 40) {
        errors.push({
          index,
          message: normalized.skipReason || 'Row type cannot be imported from CSV',
        });
      }
      continue;
    }

    try {
      if (VAULT_ITEM_TYPES.has(normalized.type)) {
        const key = vaultDuplicateKey({
          title: normalized.title,
          type: normalized.type,
          username: normalized.username,
          website: normalized.website,
        });
        const existing = vaultByKey.get(key);
        const payload = {
          title: normalized.title,
          type: normalized.type,
          category: normalized.category,
          username: normalized.username,
          password: normalized.password,
          url: normalized.website,
          notes: normalized.notes,
          isFavorite: normalized.isFavorite,
          custom_fields: normalized.custom_fields,
        };

        if (existing) {
          duplicates += 1;
          if (duplicateMode === 'skip') {
            skipped += 1;
            continue;
          }
          if (duplicateMode === 'replace') {
            await updateItemById(userId, String(existing.id || existing._id), payload);
            updated += 1;
            imported += 1;
            continue;
          }
        }

        const created = await createItem(userId, payload);
        const createdId = String((created as any)?._id || (created as any)?.id || '');
        if (createdId) {
          vaultByKey.set(key, {
            id: createdId,
            title: normalized.title,
            type: normalized.type,
            username: normalized.username,
            url: normalized.website,
          });
        }
        imported += 1;
        continue;
      }

      if (normalized.type === 'card') {
        const key = cardDuplicateKey({
          title: normalized.title,
          card_number: normalized.card_number,
          card_type: normalized.card_type,
        });
        const existing = cardByKey.get(key);
        const cardInput = {
          name: normalized.title,
          cardType: normalized.card_type,
          brand: normalized.card_brand || null,
          color: normalized.card_color || null,
          isFavorite: normalized.isFavorite,
          cardNumber: normalized.card_number || null,
          cvv: normalized.card_cvv || null,
          holderName: normalized.card_holder || null,
          expiryMonth: normalized.card_expiry_month || null,
          expiryYear: normalized.card_expiry_year || null,
          notes: normalized.notes || null,
        };

        if (existing) {
          duplicates += 1;
          if (duplicateMode === 'skip') {
            skipped += 1;
            continue;
          }
          if (duplicateMode === 'replace') {
            const result = await updateCard(userId, existing.id, cardInput);
            if (result.ok === false) {
              invalid += 1;
              if (errors.length < 40) errors.push({ index, message: result.message });
              continue;
            }
            cardByKey.set(key, result.card);
            updated += 1;
            imported += 1;
            continue;
          }
        }

        const created = await createCard(userId, cardInput);
        if (created.ok === false) {
          invalid += 1;
          if (errors.length < 40) errors.push({ index, message: created.message });
          continue;
        }
        cardByKey.set(key, created.card);
        imported += 1;
      }
    } catch (err) {
      invalid += 1;
      const message =
        err instanceof AppError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to import row';
      if (errors.length < 40) errors.push({ index, message });
      if (err instanceof AppError && err.statusCode === 403) break;
    }
  }

  try {
    await bumpVaultDataRevision(userId);
  } catch {
    // Non-fatal
  }

  return {
    summary: {
      totalRows: rows.length,
      imported,
      updated,
      skipped,
      invalid,
      duplicates,
      documentsSkipped,
      duplicateMode,
      byType,
    },
    errors,
  };
};

export const sha256Hex = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex');

export { parseScope, buildSampleCsv, NOVASAFE_CSV_VERSION };
