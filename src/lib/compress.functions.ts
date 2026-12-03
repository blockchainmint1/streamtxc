// Server functions for the /compress tool.
//
// Flow (orchestrated by src/routes/compress.tsx):
//   1. `createCompressUpload({ sizeBytes, contentType, name, preset })`
//      → presigned S3 PUT for compress/<id>/source.<ext> + a compress_jobs row.
//   2. Browser PUTs the file straight to S3 (never to IPFS — that's the point).
//   3. `startCompress({ id })` → one MediaConvert job that writes a single
//      smaller MP4 to compress/<id>/compressed.mp4.
//   4. `getCompressStatus({ id })` polls progress and hands back a short-lived
//      download link once the smaller copy exists.
//
// The MediaConvert webhook never pins these outputs: the job's userMetadata
// videoId is `compress:<id>` and the webhook returns early on that prefix.

import { createServerFn } from "@tanstack/react-start";
import { requireWalletSession } from "./wallet-auth.functions";
import {
  COMPRESS_PRESETS,
  MAX_COMPRESS_BYTES,
  MIN_COMPRESS_BYTES,
  compressAdmission,
  compressJobAllowed,
  compressResultVerdict,
  isCompressPreset,
  safeCompressExtension,
  type CompressPreset,
} from "./compress-rules";
import { isPlausibleVideo } from "./security-limits";
import { formatBytes } from "./fees";

function compressEnv() {
  return {
    inputBucket: process.env.AWS_S3_INPUT_BUCKET,
    outputBucket: process.env.AWS_S3_OUTPUT_BUCKET,
    region: process.env.AWS_REGION,
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    role: process.env.AWS_MEDIACONVERT_ROLE_ARN,
    endpoint: process.env.AWS_MEDIACONVERT_ENDPOINT,
  };
}

function compressConfigured() {
  const e = compressEnv();
  return Boolean(
    e.inputBucket &&
      e.outputBucket &&
      e.region &&
      e.accessKeyId &&
      e.secretAccessKey &&
      e.role &&
      e.endpoint,
  );
}

/** Job ids are opaque and unguessable — they are the only handle a browser has. */
function newCompressId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface CompressJobRow {
  id: string;
  wallet: string;
  preset: string;
  content_type: string | null;
  source_key: string;
  output_key: string;
  source_bytes: number | null;
  output_bytes: number | null;
  status: string;
  job_id: string | null;
  error: string | null;
  created_at: string;
}

async function loadOwnJob(id: string, wallet: string | null): Promise<CompressJobRow> {
  if (!id || !/^[a-f0-9]{24}$/.test(id)) throw new Error("Invalid job");
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: row, error } = await supabaseAdmin
    .from("compress_jobs")
    .select("id, wallet, preset, content_type, source_key, output_key, source_bytes, output_bytes, status, job_id, error, created_at")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!compressJobAllowed(row, wallet)) throw new Error("Job not found");
  return row as unknown as CompressJobRow;
}

export const isCompressConfigured = createServerFn({ method: "GET" }).handler(async () => ({
  configured: compressConfigured(),
}));

export const createCompressUpload = createServerFn({ method: "POST" })
  .middleware([requireWalletSession])
  .inputValidator((d: { sizeBytes: number; contentType: string; name: string; preset: string }) => {
    if (!isCompressPreset(d.preset)) throw new Error("Pick a size");
    const size = Number(d.sizeBytes);
    if (!Number.isFinite(size) || size <= 0) throw new Error("Unknown file size");
    if (size < MIN_COMPRESS_BYTES) throw new Error("That file is too small to be a video");
    if (size > MAX_COMPRESS_BYTES) {
      throw new Error(
        `That file is bigger than the ${formatBytes(MAX_COMPRESS_BYTES)} limit for this tool`,
      );
    }
    if (!isPlausibleVideo(size, d.contentType)) throw new Error("That doesn't look like a video file");
    if (typeof d.name !== "string" || d.name.length > 300) throw new Error("Invalid file name");
    return { sizeBytes: size, contentType: d.contentType, name: d.name, preset: d.preset };
  })
  .handler(async ({ data, context }) => {
    if (!compressConfigured()) throw new Error("Compression is not available right now");
    const wallet = context.wallet;
    if (!wallet) throw new Error("You must connect a wallet to do that.");

    const e = compressEnv();
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Throttle: a compression burns real MediaConvert minutes, so cap how many
    // one wallet can start and how many may be running at once.
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const { data: recent, error: recentErr } = await supabaseAdmin
      .from("compress_jobs")
      .select("status, created_at")
      .eq("wallet", wallet)
      .gte("created_at", since);
    if (recentErr) throw new Error(recentErr.message);
    const verdict = compressAdmission(recent ?? [], Date.now());
    if (!verdict.ok) throw new Error(verdict.reason ?? "Too many compressions");

    const id = newCompressId();
    const ext = safeCompressExtension(data.name);
    const key = `compress/${id}/source.${ext}`;
    const contentType = data.contentType || "video/mp4";

    const { createPresignedPutUrl } = await import("./aws-s3.server");
    const url = await createPresignedPutUrl({
      bucket: e.inputBucket!,
      key,
      contentType,
      expiresSeconds: 3600,
    });

    const { error: insErr } = await supabaseAdmin.from("compress_jobs").insert({
      id,
      wallet,
      preset: data.preset,
      content_type: contentType,
      source_key: key,
      output_key: `compress/${id}/compressed.mp4`,
      source_bytes: data.sizeBytes,
      status: "uploading",
    });
    if (insErr) throw new Error(insErr.message);

    return { id, url, key, bucket: e.inputBucket! };
  });

export const startCompress = createServerFn({ method: "POST" })
  .middleware([requireWalletSession])
  .inputValidator((d: { id: string }) => {
    if (!d.id || d.id.length > 64) throw new Error("Invalid job");
    return d;
  })
  .handler(async ({ data, context }) => {
    const e = compressEnv();
    if (!compressConfigured()) throw new Error("Compression is not available right now");
    const row = await loadOwnJob(data.id, context.wallet);
    if (row.status === "processing" || row.status === "done") {
      return { jobId: row.job_id ?? null, already: true as const };
    }

    const { headObject } = await import("./aws-s3.server");
    // A missing file can come back as "denied" rather than "not found";
    // either way the upload isn't there, so say that in plain words.
    const meta = await headObject(e.inputBucket!, row.source_key).catch((err: unknown) => {
      console.error("[compress] source check failed", row.id, err);
      return null;
    });
    if (!meta || meta.size < MIN_COMPRESS_BYTES) {
      throw new Error("The upload didn't finish — try sending the file again");
    }

    // Charge from the prepaid TXC balance (same one live streaming uses).
    const { compressPriceUsd } = await import("./compress-rules");
    const { ADMIN_WALLET } = await import("./admin");
    const { usdToTxc8 } = await import("./meeting-rules");
    const { getTxcUsdPrice } = await import("./txc-price.server");
    const credits = await import("./live-credits.functions");
    const priceUsd = compressPriceUsd(meta.size, context.wallet, ADMIN_WALLET);
    const priceTxc = priceUsd > 0 ? usdToTxc8(priceUsd, (await getTxcUsdPrice()).usd) : 0;
    if (priceTxc > 0) {
      await credits.syncDepositsForWallet(context.wallet).catch(() => null);
      const balance = await credits.computeBalance(context.wallet);
      if (balance < priceTxc) {
        throw new Error(
          `This compression costs ${priceTxc} TXC (about $${priceUsd.toFixed(2)}). Your prepaid balance is ${balance.toFixed(4)} TXC — top up on the Live page first.`,
        );
      }
    }

    const preset: CompressPreset = isCompressPreset(row.preset) ? row.preset : "720p";
    const p = COMPRESS_PRESETS[preset];
    const { startCompressTranscode } = await import("./aws-mediaconvert.server");
    const started = await startCompressTranscode({
      inputUri: `s3://${e.inputBucket}/${row.source_key}`,
      outputPrefix: `s3://${e.outputBucket}/compress/${row.id}/`,
      videoId: `compress:${row.id}`,
      width: p.width,
      height: p.height,
      maxBitrate: p.maxBitrate,
      audioBitrate: p.audioBitrate,
    }).catch((err: unknown) => {
      // Keep the provider's wording in server logs only.
      console.error("[compress] MediaConvert start failed", row.id, err);
      throw new Error("We couldn't start the compression. Your upload is safe — try Start again in a minute.");
    });
    const { jobId } = started;

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await supabaseAdmin
      .from("compress_jobs")
      .update({
        status: "processing",
        job_id: jobId,
        source_bytes: meta.size,
        error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.id);

    if (priceTxc > 0) {
      await (supabaseAdmin as any).from("live_credit_ledger").insert({
        wallet: context.wallet,
        delta_txc: -priceTxc,
        kind: "compress",
        note: `compress ${row.id}`,
      });
    }

    return { jobId, already: false as const, priceTxc };
  });

export const getCompressStatus = createServerFn({ method: "GET" })
  .middleware([requireWalletSession])
  .inputValidator((d: { id: string }) => {
    if (!d.id || d.id.length > 64) throw new Error("Invalid job");
    return d;
  })
  .handler(async ({ data, context }) => {
    const e = compressEnv();
    const row = await loadOwnJob(data.id, context.wallet);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { createPresignedGetUrl } = await import("./aws-s3.server");

    const finish = async (status: string, outputBytes: number | null, error: string | null) => {
      // A job that fails after being charged gets its TXC back, exactly once.
      if (status === "failed" && row.status === "processing") {
        const note = `compress ${row.id}`;
        const ledger = (supabaseAdmin as any).from("live_credit_ledger");
        const { data: paid } = await ledger.select("delta_txc,kind").eq("wallet", row.wallet).eq("note", note);
        const rows = (paid ?? []) as Array<{ delta_txc: number | string; kind: string }>;
        const charged = rows.filter((r) => r.kind === "compress").reduce((a, r) => a - Number(r.delta_txc), 0);
        const refunded = rows.some((r) => r.kind === "compress_refund");
        if (charged > 0 && !refunded) {
          await (supabaseAdmin as any).from("live_credit_ledger").insert({
            wallet: row.wallet, delta_txc: charged, kind: "compress_refund", note,
          });
        }
      }
      await supabaseAdmin
        .from("compress_jobs")
        .update({ status, output_bytes: outputBytes, error, updated_at: new Date().toISOString() })
        .eq("id", row.id);
      return {
        status,
        outputBytes,
        error,
        sourceBytes: row.source_bytes,
        preset: row.preset,
        downloadUrl:
          status === "done" && outputBytes
            ? await createPresignedGetUrl({
                bucket: e.outputBucket!,
                key: row.output_key,
                expiresSeconds: 900,
                downloadName: `compressed-${row.id}.mp4`,
              })
            : null,
        verdict: compressResultVerdict(row.source_bytes, outputBytes),
      };
    };

    if (row.status === "done") {
      return finish("done", row.output_bytes ?? null, null);
    }
    if (row.status === "failed") {
      return finish("failed", null, row.error ?? "Compression failed");
    }
    if (!row.job_id) {
      return { status: row.status, downloadUrl: null, error: null, sourceBytes: row.source_bytes, preset: row.preset, outputBytes: null, verdict: null };
    }

    const { describeJob } = await import("./aws-mediaconvert.server");
    const { headObject } = await import("./aws-s3.server");
    try {
      const job = await describeJob(row.job_id);
      const s = job.job?.status ?? "PROCESSING";
      if (s === "COMPLETE") {
        const meta = await headObject(e.outputBucket!, row.output_key);
        if (!meta || meta.size < MIN_COMPRESS_BYTES) {
          return finish("failed", null, "The finished file came out empty — try again");
        }
        return finish("done", meta.size, null);
      }
      if (s === "ERROR" || s === "CANCELLED") {
        return finish("failed", null, job.job?.errorMessage ?? "Compression failed");
      }
      return {
        status: "processing",
        percent: job.job?.jobPercentComplete ?? 0,
        downloadUrl: null,
        error: null,
        sourceBytes: row.source_bytes,
        preset: row.preset,
        outputBytes: null,
        verdict: null,
      };
    } catch (err) {
      // A transient describeJob failure must not destroy a running job.
      return {
        status: "processing",
        percent: 0,
        downloadUrl: null,
        error: null,
        sourceBytes: row.source_bytes,
        preset: row.preset,
        outputBytes: null,
        verdict: null,
        note: "status unavailable",
      };
    }
  });

export const listCompressJobs = createServerFn({ method: "GET" })
  .middleware([requireWalletSession])
  .handler(async ({ context }) => {
    const wallet = context.wallet;
    if (!wallet) return [];
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("compress_jobs")
      .select("id, preset, status, source_bytes, output_bytes, created_at")
      .eq("wallet", wallet)
      .order("created_at", { ascending: false })
      .limit(10);
    if (error) throw new Error(error.message);
    return data ?? [];
  });

/** Throw away both the uploaded original and the smaller copy. */
export const deleteCompressJob = createServerFn({ method: "POST" })
  .middleware([requireWalletSession])
  .inputValidator((d: { id: string }) => {
    if (!d.id || d.id.length > 64) throw new Error("Invalid job");
    return d;
  })
  .handler(async ({ data, context }) => {
    const e = compressEnv();
    const row = await loadOwnJob(data.id, context.wallet);
    const { deleteObject } = await import("./aws-s3.server");
    await Promise.all([
      deleteObject(e.inputBucket!, row.source_key),
      deleteObject(e.outputBucket!, row.output_key),
    ]);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.from("compress_jobs").delete().eq("id", row.id);
    if (error) throw new Error(error.message);
    return { ok: true };
  });
