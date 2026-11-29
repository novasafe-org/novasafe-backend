import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDocumentRelativePath,
  sanitizeDocumentsRelativePath,
} from './nas-paths';

describe('sanitizeDocumentsRelativePath', () => {
  it('returns empty for root', () => {
    assert.equal(sanitizeDocumentsRelativePath(''), '');
    assert.equal(sanitizeDocumentsRelativePath(null), '');
  });

  it('joins sanitized segments', () => {
    assert.equal(sanitizeDocumentsRelativePath('Tax/2024'), 'Tax/2024');
    // `..` segments become `_` via sanitizePathSegment (no traversal).
    assert.equal(sanitizeDocumentsRelativePath('../evil/../ok'), '_/evil/_/ok');
  });
});

describe('buildDocumentRelativePath', () => {
  it('puts files at documents root when no folder path', () => {
    const path = buildDocumentRelativePath('user123', 'a.pdf');
    assert.match(path, /^novasafe\/user123\/documents\/\d+-a\.pdf$/);
  });

  it('nests under folder relative path', () => {
    const path = buildDocumentRelativePath('user123', 'a.pdf', 'Tax/2024');
    assert.match(path, /^novasafe\/user123\/documents\/Tax\/2024\/\d+-a\.pdf$/);
  });
});
