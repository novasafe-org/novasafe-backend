#!/usr/bin/env tsx
/**
 * Backfill missing `isExpired` on vault cards (defaults to false).
 *
 * Safe / idempotent: only touches docs where the field is absent.
 *
 * Usage (from services/core, with Mongo env loaded):
 *   pnpm exec tsx src/scripts/backfill-card-is-expired.ts
 */
import { MongoClient } from 'mongodb';

const uri = process.env.MONGODB_URI || process.env.MONGO_URI || '';
const dbName = process.env.MONGODB_DB || process.env.MONGO_DB || 'mobile_vault';

async function main(): Promise<void> {
  if (!uri) {
    console.error('Set MONGODB_URI (or MONGO_URI) before running this backfill.');
    process.exit(1);
  }

  const client = new MongoClient(uri);
  await client.connect();
  try {
    const col = client.db(dbName).collection('cards');
    const result = await col.updateMany(
      { isExpired: { $exists: false } },
      { $set: { isExpired: false } },
    );
    console.log(
      JSON.stringify({
        matched: result.matchedCount,
        modified: result.modifiedCount,
        message: 'Backfilled isExpired=false where missing',
      }),
    );
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
