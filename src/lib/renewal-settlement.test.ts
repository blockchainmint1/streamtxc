/// <reference types="bun" />
import { expect, test } from "bun:test";
import { renewalSettlement, renewalChainStatus, renewalCountdownReset } from "./audit-access-rules";

const H = 3_600_000;

test("a mined renewal is kept", () => {
  expect(renewalSettlement({ found: true, confirmed: true }, 5 * 60_000)).toBe("confirm");
});

test("a renewal still in the mempool waits", () => {
  expect(renewalSettlement({ found: true, confirmed: false }, 10 * H)).toBe("wait");
});

test("a renewal that disappears from the node is taken back", () => {
  expect(renewalSettlement({ found: false, confirmed: false }, 30 * 60_000)).toBe("wait");
  expect(renewalSettlement({ found: false, confirmed: false }, 3 * H)).toBe("reverse");
});

test("a renewal that never confirms is taken back after 72 hours", () => {
  expect(renewalSettlement({ found: true, confirmed: false }, 73 * H)).toBe("reverse");
});

test("renewalChainStatus records a mempool payment as mempool so the watcher can reverse it", () => {
  expect(renewalChainStatus({ confirmed: false })).toBe("mempool");
});
test("renewalChainStatus records a mined payment as confirmed", () => {
  expect(renewalChainStatus({ confirmed: true })).toBe("confirmed");
});

test("an unconfirmed renewal leaves the removal countdown running", () => {
  expect(renewalCountdownReset(false)).toEqual({});
});
test("a confirmed renewal cancels the removal countdown", () => {
  const reset = renewalCountdownReset(true);
  expect(reset.unpin_after).toBeNull();
  expect(reset.expiring_at).toBeNull();
  expect(reset.status).toBe("active");
});
