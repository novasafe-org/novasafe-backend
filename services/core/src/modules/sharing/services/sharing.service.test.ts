import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  expiresAtFromChoice,
  normalizeEmailsForTest,
  parseExpiryDays,
  isKnownSharePermission,
  parsePermission,
  parseShareExpiry,
  parseShareExpiryStrict,
  permissionLabel,
} from './sharing.service';

describe('sharing.service helpers', () => {
  it('maps permission labels', () => {
    assert.equal(permissionLabel('Editor'), 'Can edit');
    assert.equal(permissionLabel('Viewer'), 'View only');
    assert.equal(permissionLabel('Admin'), 'View only');
  });

  it('parses permission aliases', () => {
    assert.equal(parsePermission('can-edit'), 'Editor');
    assert.equal(parsePermission('Can edit'), 'Editor');
    assert.equal(parsePermission('edit'), 'Editor');
    assert.equal(parsePermission('viewer'), 'Viewer');
    assert.equal(parsePermission(''), 'Viewer');
  });

  it('parses expiry presets and defaults to 7', () => {
    assert.equal(parseExpiryDays(1), 1);
    assert.equal(parseExpiryDays(2), 2);
    assert.equal(parseExpiryDays(3), 3);
    assert.equal(parseExpiryDays(7), 7);
    assert.equal(parseExpiryDays(15), 15);
    assert.equal(parseExpiryDays(30), 30);
    assert.equal(parseExpiryDays(9), 7);
    assert.equal(parseExpiryDays('nope'), 7);
    assert.equal(parseExpiryDays(undefined), 7);
  });

  it('parses never-expiring shares', () => {
    assert.equal(parseShareExpiry(0), null);
    assert.equal(parseShareExpiry(null), null);
    assert.equal(parseShareExpiry('never'), null);
    assert.equal(parseShareExpiry(7, true), null);
    assert.equal(parseShareExpiry(undefined), 7);
    assert.equal(parseShareExpiry(2), 2);
    assert.equal(parseShareExpiry(30), 30);
    assert.equal(parseShareExpiryStrict(9), undefined);
    assert.equal(parseShareExpiryStrict(0), null);
    assert.equal(parseShareExpiryStrict(30), 30);
    assert.equal(parseShareExpiryStrict(undefined, true), null);
    assert.equal(isKnownSharePermission('Editor'), true);
    assert.equal(isKnownSharePermission('viewer'), true);
    assert.equal(isKnownSharePermission('Admin'), false);
    assert.equal(expiresAtFromChoice(null), null);
    const now = new Date('2026-01-01T00:00:00.000Z');
    assert.equal(
      expiresAtFromChoice(2, now)?.toISOString(),
      '2026-01-03T00:00:00.000Z',
    );
    assert.equal(
      expiresAtFromChoice(30, now)?.toISOString(),
      '2026-01-31T00:00:00.000Z',
    );
  });

  it('normalizes emails, dedupes, and drops invalid', () => {
    assert.deepEqual(
      normalizeEmailsForTest(['  A@B.com ', 'a@b.com', 'bad', 'x@y.z']),
      ['a@b.com', 'x@y.z'],
    );
    assert.deepEqual(normalizeEmailsForTest('not-an-array'), []);
    assert.deepEqual(normalizeEmailsForTest([]), []);
  });
});
