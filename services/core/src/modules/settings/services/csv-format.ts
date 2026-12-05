/**
 * NovaSafe CSV transfer format (v2, backward-compatible with v1 columns).
 *
 * Architecture
 * ------------
 * - `login` | `note` | `key`  → vaultItems (encrypted credential payload)
 * - `card`                    → cards collection (separate encrypted payload)
 * - `document`                → documents metadata only in CSV
 *                               (file bytes live on NAS; CSV cannot restore binaries)
 *
 * Export: clients may build CSV locally after reveal, or ask the server to
 * generate after re-auth. Server never persists CSV secret bytes in history.
 *
 * Import: client parses CSV → POST structured `rows`. Preview validates without
 * writes; apply uses duplicateMode per type.
 */

export const NOVASAFE_CSV_VERSION = 'v2';

/** v1 columns (always first) + v2 extensions for cards/documents. */
export const NOVASAFE_CSV_COLUMNS = [
  // v1
  'title',
  'type',
  'username',
  'password',
  'website',
  'notes',
  'category',
  'favorite',
  'created_at',
  'updated_at',
  'custom_fields_json',
  // v2 — cards
  'card_number',
  'card_holder',
  'card_expiry_month',
  'card_expiry_year',
  'card_cvv',
  'card_brand',
  'card_color',
  'card_type',
  // v2 — documents (metadata only)
  'document_mime',
  'document_size',
  'document_checksum',
  'document_id',
] as const;

export type NovaSafeCsvColumn = (typeof NOVASAFE_CSV_COLUMNS)[number];

export const NOVASAFE_CSV_REQUIRED_COLUMNS = ['title', 'type'] as const;

export const CSV_IMPORT_MAX_ROWS = 2000;

export const CSV_FIELD_LIMITS: Record<NovaSafeCsvColumn, number> = {
  title: 200,
  type: 32,
  username: 320,
  password: 512,
  website: 2048,
  notes: 8000,
  category: 100,
  favorite: 16,
  created_at: 64,
  updated_at: 64,
  custom_fields_json: 16000,
  card_number: 32,
  card_holder: 200,
  card_expiry_month: 4,
  card_expiry_year: 8,
  card_cvv: 8,
  card_brand: 40,
  card_color: 16,
  card_type: 32,
  document_mime: 120,
  document_size: 24,
  document_checksum: 128,
  document_id: 40,
};

export type ImportRowType = 'login' | 'note' | 'key' | 'card' | 'document';

export const VAULT_ITEM_TYPES = new Set<ImportRowType>(['login', 'note', 'key']);
export const SUPPORTED_IMPORT_TYPES = new Set<ImportRowType>([
  'login',
  'note',
  'key',
  'card',
  'document',
]);

/** Types that can be written on import (document binary cannot). */
export const IMPORTABLE_TYPES = new Set<ImportRowType>(['login', 'note', 'key', 'card']);

export type DuplicateHandlingMode = 'skip' | 'replace' | 'copy';

export const parseDuplicateMode = (raw: unknown): DuplicateHandlingMode => {
  const mode = String(raw || 'skip').toLowerCase().trim();
  if (mode === 'replace' || mode === 'copy' || mode === 'skip') return mode;
  return 'skip';
};

export const normalizeImportType = (raw: unknown): ImportRowType | null => {
  const t = String(raw || 'login').toLowerCase().trim();
  if (t === 'password' || t === 'credential') return 'login';
  if (SUPPORTED_IMPORT_TYPES.has(t as ImportRowType)) return t as ImportRowType;
  return null;
};

export type CsvRow = Partial<Record<NovaSafeCsvColumn, string>>;

export const SAMPLE_CSV_ROWS: CsvRow[] = [
  {
    title: 'Github',
    type: 'login',
    username: 'user@example.com',
    password: 'StrongPass123!',
    website: 'https://github.com',
    notes: 'Personal account',
    category: 'Work',
    favorite: 'true',
    created_at: '',
    updated_at: '',
    custom_fields_json: '',
  },
  {
    title: 'Wi-Fi note',
    type: 'note',
    username: '',
    password: '',
    website: '',
    notes: 'Guest network password is written on the router.',
    category: 'note',
    favorite: 'false',
  },
  {
    title: 'Visa Rewards',
    type: 'card',
    username: '',
    password: '',
    website: '',
    notes: 'Primary card',
    category: 'card',
    favorite: 'true',
    card_number: '4111111111111111',
    card_holder: 'Jane Doe',
    card_expiry_month: '12',
    card_expiry_year: '2030',
    card_cvv: '123',
    card_brand: 'Visa',
    card_color: '#1A73E8',
    card_type: 'credit',
  },
  {
    title: 'Passport scan.pdf',
    type: 'document',
    notes: 'Metadata-only row — binary files are not restored from CSV.',
    category: 'document',
    favorite: 'false',
    document_mime: 'application/pdf',
    document_size: '245760',
    document_checksum: '',
    document_id: '',
  },
];

export const escapeCsvValue = (value: unknown): string => {
  const raw = value == null ? '' : String(value);
  const escaped = raw.replace(/"/g, '""');
  return /[",\n\r]/.test(escaped) ? `"${escaped}"` : escaped;
};

export const rowsToCsv = (rows: Array<Record<string, unknown>>): string => {
  const header = NOVASAFE_CSV_COLUMNS.join(',');
  const body = rows
    .map((row) =>
      NOVASAFE_CSV_COLUMNS.map((column) => escapeCsvValue(row[column] ?? '')).join(','),
    )
    .join('\n');
  return `${header}\n${body}\n`;
};

export const buildSampleCsv = (): string => rowsToCsv(SAMPLE_CSV_ROWS);
