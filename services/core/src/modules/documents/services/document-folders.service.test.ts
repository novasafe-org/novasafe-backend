import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateFolderNameWords, normalizeDocFolderColor } from './document-folders.service';

describe('validateFolderNameWords', () => {
  it('accepts up to 10 words', () => {
    const r = validateFolderNameWords('one two three four five six seven eight nine ten');
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.name, 'one two three four five six seven eight nine ten');
  });

  it('rejects more than 10 words with clear message', () => {
    const r = validateFolderNameWords('one two three four five six seven eight nine ten eleven');
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.match(r.message, /at most 10 words/i);
    }
  });

  it('rejects empty name', () => {
    const r = validateFolderNameWords('   ');
    assert.equal(r.ok, false);
  });

  it('collapses whitespace', () => {
    const r = validateFolderNameWords('  Tax   2024  ');
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.name, 'Tax 2024');
  });
});

describe('normalizeDocFolderColor', () => {
  it('normalizes short hex', () => {
    assert.equal(normalizeDocFolderColor('#abc'), '#AABBCC');
  });

  it('returns null for invalid', () => {
    assert.equal(normalizeDocFolderColor('blue'), null);
  });
});
