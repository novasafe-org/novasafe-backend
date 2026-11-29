import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDocumentFolderCreateArgs,
  buildDocumentRelativePath,
  buildDocumentsDirectoryPath,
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

describe('buildDocumentFolderCreateArgs', () => {
  it('uses documents root as parent for top-level folders', () => {
    assert.deepEqual(buildDocumentFolderCreateArgs('user123', 'Tax'), {
      parentPath: 'novasafe/user123/documents',
      name: 'Tax',
    });
  });

  it('nests under parent relative path', () => {
    assert.deepEqual(buildDocumentFolderCreateArgs('user123', 'Tax/2024'), {
      parentPath: 'novasafe/user123/documents/Tax',
      name: '2024',
    });
  });
});

describe('buildDocumentsDirectoryPath', () => {
  it('returns documents root and nested dirs', () => {
    assert.equal(buildDocumentsDirectoryPath('user123'), 'novasafe/user123/documents');
    assert.equal(
      buildDocumentsDirectoryPath('user123', 'Tax/2024'),
      'novasafe/user123/documents/Tax/2024',
    );
  });
});
