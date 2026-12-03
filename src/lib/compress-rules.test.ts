import { describe, expect, test } from "bun:test";
import {
  MAX_COMPRESS_BYTES,
  MAX_COMPRESS_JOBS_PER_HOUR,
  MAX_COMPRESS_IN_FLIGHT,
  COMPRESS_PRESETS,
  isCompressPreset,
  safeCompressExtension,
  compressAdmission,
  compressJobAllowed,
  compressResultVerdict,
  type CompressJobState,
} from "./compress-rules";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-03T15:00:00.000Z");

function job(minutesAgo: number, status = "done"): CompressJobState {
  return { status, created_at: new Date(NOW - minutesAgo * 60_000).toISOString() };
}

describe("compress size limits", () => {
  test("the ceiling sits under S3's 5 GiB single-PUT cap", () => {
    expect(MAX_COMPRESS_BYTES).toBe(4_831_838_208);
    expect(MAX_COMPRESS_BYTES).toBeLessThan(5 * 1024 * 1024 * 1024);
  });

  test("720p preset keeps the ladder's proven numbers", () => {
    expect(COMPRESS_PRESETS["720p"].width).toBe(1280);
    expect(COMPRESS_PRESETS["720p"].height).toBe(720);
    expect(COMPRESS_PRESETS["720p"].maxBitrate).toBe(2_500_000);
    expect(COMPRESS_PRESETS["720p"].audioBitrate).toBe(128_000);
  });

  test("360p is the smallest preset", () => {
    expect(COMPRESS_PRESETS["360p"].maxBitrate).toBe(600_000);
    expect(COMPRESS_PRESETS["360p"].height).toBe(360);
  });

  test("only the three shipped presets are accepted", () => {
    expect(isCompressPreset("720p")).toBe(true);
    expect(isCompressPreset("480p")).toBe(true);
    expect(isCompressPreset("360p")).toBe(true);
    expect(isCompressPreset("1080p")).toBe(false);
    expect(isCompressPreset("")).toBe(false);
    expect(isCompressPreset(null)).toBe(false);
    expect(isCompressPreset(undefined)).toBe(false);
  });
});

describe("compress file naming", () => {
  test("known container extensions survive", () => {
    expect(safeCompressExtension("My Clip.MP4")).toBe("mp4");
    expect(safeCompressExtension("screen recording.mov")).toBe("mov");
    expect(safeCompressExtension("capture.mkv")).toBe("mkv");
  });

  test("unknown or missing extensions fall back to bin", () => {
    expect(safeCompressExtension("payload.exe")).toBe("bin");
    expect(safeCompressExtension("noextension")).toBe("bin");
    expect(safeCompressExtension("trailing.")).toBe("bin");
    expect(safeCompressExtension(null)).toBe("bin");
  });

  test("a path in the filename never leaks into the extension", () => {
    expect(safeCompressExtension("../../etc/passwd")).toBe("bin");
    expect(safeCompressExtension("C:\\videos\\a.mp4")).toBe("mp4");
  });
});

describe("compress admission", () => {
  test("a wallet with no history may start", () => {
    expect(compressAdmission([], NOW)).toEqual({ ok: true });
  });

  test("the hourly cap blocks further jobs", () => {
    const jobs = Array.from({ length: MAX_COMPRESS_JOBS_PER_HOUR }, (_, i) => job(i * 5));
    const verdict = compressAdmission(jobs, NOW);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("5");
  });

  test("jobs older than an hour no longer count", () => {
    const jobs = Array.from({ length: MAX_COMPRESS_JOBS_PER_HOUR }, (_, i) => job(61 + i));
    expect(compressAdmission(jobs, NOW)).toEqual({ ok: true });
  });

  test("two unfinished jobs are enough to wait", () => {
    const jobs = [job(3, "processing"), job(2, "uploading")];
    expect(jobs.length).toBe(MAX_COMPRESS_IN_FLIGHT);
    const verdict = compressAdmission(jobs, NOW);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("running");
  });

  test("finished jobs do not block a new one", () => {
    const jobs = [job(3, "done"), job(2, "done"), job(1, "failed")];
    expect(compressAdmission(jobs, NOW)).toEqual({ ok: true });
  });
});

describe("compress ownership", () => {
  test("only the wallet that started the job may open it", () => {
    expect(compressJobAllowed({ wallet: "walletA" }, "walletA")).toBe(true);
    expect(compressJobAllowed({ wallet: "walletA" }, "walletB")).toBe(false);
    expect(compressJobAllowed({ wallet: "walletA" }, null)).toBe(false);
    expect(compressJobAllowed(null, "walletA")).toBe(false);
  });
});

describe("compress result", () => {
  test("a smaller copy reports the real saving", () => {
    expect(compressResultVerdict(4_000_000_000, 1_000_000_000)).toEqual({
      savedBytes: 3_000_000_000,
      savedPercent: 75,
      worthIt: true,
    });
  });

  test("a copy that came out bigger is not worth using", () => {
    const v = compressResultVerdict(1_000_000, 1_200_000);
    expect(v.worthIt).toBe(false);
    expect(v.savedPercent).toBe(-20);
  });

  test("missing sizes never claim a saving", () => {
    expect(compressResultVerdict(null, null).worthIt).toBe(false);
  });
});

describe("compress pricing", () => {
  const GIB = 1024 * 1024 * 1024;
  test("price is 5x our cost, within the 3x-10x band", async () => {
    const r = await import("./compress-rules");
    const ratio = r.COMPRESS_PRICE_USD_PER_GIB / r.COMPRESS_COST_USD_PER_GIB;
    expect(ratio).toBeGreaterThanOrEqual(3);
    expect(ratio).toBeLessThanOrEqual(10);
  });
  test("a 4 GiB file costs $10", async () => {
    const { compressPriceUsd } = await import("./compress-rules");
    expect(compressPriceUsd(4 * GIB, "Tsomeone", "Tadmin")).toBe(10);
  });
  test("tiny files pay the minimum", async () => {
    const { compressPriceUsd } = await import("./compress-rules");
    expect(compressPriceUsd(1_000_000, "Tsomeone", "Tadmin")).toBe(0.25);
  });
  test("admin compresses free", async () => {
    const { compressPriceUsd } = await import("./compress-rules");
    expect(compressPriceUsd(4 * GIB, "Tadmin", "Tadmin")).toBe(0);
  });
});
