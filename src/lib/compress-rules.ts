// Rules for the /compress tool: what we accept, how big, how often.
// Pure + browser-safe so the tests can run it directly.

/** S3 single-PUT ceiling is 5 GiB; leave headroom so a 4K file still fits. */
export const MAX_COMPRESS_BYTES = 4.5 * 1024 * 1024 * 1024; // 4,831,838,208
/** Reuse the same junk-file floor as uploads. */
export const MIN_COMPRESS_BYTES = 100 * 1024;
/** A wallet may start at most this many compression jobs per rolling hour. */
export const MAX_COMPRESS_JOBS_PER_HOUR = 5;
/** ...and have at most this many not-yet-finished at once. */
export const MAX_COMPRESS_IN_FLIGHT = 2;

export const COMPRESS_PRESETS = {
  "720p": {
    label: "Good — 720p",
    hint: "Best for talking-head video. Usually cuts a 1080p file by half or more.",
    width: 1280,
    height: 720,
    maxBitrate: 2_500_000,
    audioBitrate: 128_000,
  },
  "480p": {
    label: "Smaller — 480p",
    hint: "Still clear on a phone. Good when the file only has to be watchable.",
    width: 854,
    height: 480,
    maxBitrate: 1_200_000,
    audioBitrate: 96_000,
  },
  "360p": {
    label: "Smallest — 360p",
    hint: "Tiny. For audio-heavy clips you just want to keep as a record.",
    width: 640,
    height: 360,
    maxBitrate: 600_000,
    audioBitrate: 64_000,
  },
} as const;

export type CompressPreset = keyof typeof COMPRESS_PRESETS;

export function isCompressPreset(value: unknown): value is CompressPreset {
  return typeof value === "string" && Object.hasOwn(COMPRESS_PRESETS, value);
}

/** Container extensions we are willing to name the stored file with. */
const ALLOWED_EXTENSIONS = new Set(["mp4", "mov", "m4v", "mkv", "webm", "avi", "ts", "mts"]);

/**
 * Turn a browser-supplied filename into a safe extension for the S3 key.
 * Anything unexpected becomes "bin" — the key never carries the user's name.
 */
export function safeCompressExtension(name: string | null | undefined): string {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return "bin";
  const ext = base.slice(dot + 1).toLowerCase();
  return ALLOWED_EXTENSIONS.has(ext) ? ext : "bin";
}

export interface CompressJobState {
  status: string;
  created_at: string;
}

export interface CompressAdmission {
  ok: boolean;
  reason?: string;
}

/**
 * Decide whether this wallet may start another compression job.
 * `jobs` is that wallet's rows from the last hour (any status).
 */
export function compressAdmission(
  jobs: CompressJobState[],
  nowMs: number,
): CompressAdmission {
  if (!Array.isArray(jobs) || jobs.length === 0) return { ok: true };
  const hourAgo = nowMs - 3_600_000;
  const recent = jobs.filter((j) => Date.parse(j.created_at) >= hourAgo);
  if (recent.length >= MAX_COMPRESS_JOBS_PER_HOUR) {
    return {
      ok: false,
      reason: `You've started ${MAX_COMPRESS_JOBS_PER_HOUR} compressions in the last hour. Try again later.`,
    };
  }
  const inFlight = recent.filter(
    (j) => j.status === "uploading" || j.status === "starting" || j.status === "processing",
  );
  if (inFlight.length >= MAX_COMPRESS_IN_FLIGHT) {
    return {
      ok: false,
      reason: "You already have compressions running. Wait for one to finish first.",
    };
  }
  return { ok: true };
}

/** Only the wallet that started a job may see or delete it. */
export function compressJobAllowed(
  row: { wallet: string | null } | null | undefined,
  wallet: string | null | undefined,
): boolean {
  return !!row && !!wallet && row.wallet === wallet;
}

/**
 * What to tell the user once the smaller copy is ready: the smaller copy is
 * only worth using if it actually came out smaller.
 */
export function compressResultVerdict(
  sourceBytes: number | null | undefined,
  outputBytes: number | null | undefined,
): { savedBytes: number; savedPercent: number; worthIt: boolean } {
  const src = Number.isFinite(sourceBytes ?? NaN) ? (sourceBytes as number) : 0;
  const out = Number.isFinite(outputBytes ?? NaN) ? (outputBytes as number) : 0;
  const savedBytes = src - out;
  const savedPercent = src > 0 ? Math.round((savedBytes / src) * 100) : 0;
  return { savedBytes, savedPercent, worthIt: savedBytes > 0 };
}

/** Our Amazon cost is about $0.50 per GiB of original video (transcode + storage + transfer). */
export const COMPRESS_COST_USD_PER_GIB = 0.5;
/** We charge 5x cost — inside the 3x–10x band the owner set. */
export const COMPRESS_PRICE_USD_PER_GIB = 2.5;
/** Smallest charge for any compression. */
export const COMPRESS_MIN_PRICE_USD = 0.25;

/** USD price for compressing a file of this size; the admin wallet pays nothing. */
export function compressPriceUsd(sourceBytes: number, wallet: string | null | undefined, adminWallet: string): number {
  if (wallet && wallet === adminWallet) return 0;
  const gib = Math.max(0, Number.isFinite(sourceBytes) ? sourceBytes : 0) / (1024 * 1024 * 1024);
  return Math.max(COMPRESS_MIN_PRICE_USD, Math.round(gib * COMPRESS_PRICE_USD_PER_GIB * 100) / 100);
}
