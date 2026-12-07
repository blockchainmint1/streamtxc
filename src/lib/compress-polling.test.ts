import { describe, expect, test } from "bun:test";
import { pollCompression } from "./compress-polling";

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

describe("compression progress recovery", () => {
  test("a failed fetch retries and accepts completion without declaring job failure", async () => {
    const replies: Array<{ status: string; percent: number } | Error> = [
      { status: "processing", percent: 85 }, new TypeError("Failed to fetch"),
      { status: "done", percent: 100 },
    ];
    const observed: string[] = [];
    let unavailable = 0;
    const ticks: Array<() => void> = [];
    const stop = pollCompression({
      check: async () => {
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return reply ?? null;
      },
      onStatus: (s) => { observed.push(`${s.status}:${s.percent}`); },
      onUnavailable: () => { unavailable++; },
      intervalMs: 5000,
      schedule: (tick, delay) => { expect(delay).toBe(5000); ticks.push(tick); return () => {}; },
    });
    await flush();
    ticks.shift()?.(); await flush();
    expect(observed).toEqual(["processing:85"]);
    expect(unavailable).toBe(1);
    ticks.shift()?.(); await flush();
    expect(observed).toEqual(["processing:85", "done:100"]);
    expect(ticks).toHaveLength(0);
    stop();
  });

  test("an actual failed status is delivered and stops polling", async () => {
    const observed: string[] = [];
    let scheduled = 0;
    pollCompression({
      check: async () => ({ status: "failed" }),
      onStatus: (s) => { observed.push(s.status); },
      onUnavailable: () => { throw new Error("Unexpected refresh failure"); },
      intervalMs: 5000,
      schedule: () => { scheduled++; return () => {}; },
    });
    await flush();
    expect(observed).toEqual(["failed"]);
    expect(scheduled).toBe(0);
  });

  test("stopping an in-flight request ignores its late response", async () => {
    let resolve: ((s: { status: string }) => void) | undefined;
    let updates = 0;
    let scheduled = 0;
    const stop = pollCompression({
      check: () => new Promise<{ status: string }>((r) => { resolve = r; }),
      onStatus: () => { updates++; },
      onUnavailable: () => { updates++; },
      intervalMs: 5000,
      schedule: () => { scheduled++; return () => {}; },
    });
    stop(); resolve?.({ status: "done" }); await flush();
    expect(updates).toBe(0);
    expect(scheduled).toBe(0);
  });
});