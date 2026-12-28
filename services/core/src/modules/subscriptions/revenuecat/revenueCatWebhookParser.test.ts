import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseRevenueCatWebhookBody,
  resolveTransferPeerUserIds,
  resolveWebhookAppUserId,
} from "./revenueCatWebhookParser";

const to = "6a0f58303be15632665bc3c3";
const from = "6a0f55073be15632665bc3bb";

describe("parseRevenueCatWebhookBody", () => {
  it("accepts TRANSFER events that omit app_user_id", () => {
    const parsed = parseRevenueCatWebhookBody({
      event: {
        id: "evt_1",
        type: "TRANSFER",
        transferred_from: ["$RCAnonymousID:abc", from],
        transferred_to: ["$RCAnonymousID:def", to],
      },
    });
    assert.ok(parsed);
    assert.equal(resolveWebhookAppUserId(parsed), to);
    assert.deepEqual(resolveTransferPeerUserIds(parsed, to), [from]);
  });

  it("still rejects purchase events without a user id", () => {
    assert.equal(parseRevenueCatWebhookBody({ event: { id: "evt_2", type: "INITIAL_PURCHASE" } }), null);
  });
});
