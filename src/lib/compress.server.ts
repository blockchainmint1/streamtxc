// Server-only settlement for /compress jobs. Called by the signed MediaConvert
// webhook (fires once per job, even if the tab is closed) and by status polls.
// The conditional status update means only one caller ever settles a job, and
// the ledger's unique (note, kind) index means a refund can only land once.
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export function compressLedgerNote(id: string) {
  return `compress ${id}`;
}

/** Flip a processing job to done/failed exactly once; refund if it failed. Returns true if this call settled it. */
export async function settleCompressJob(
  id: string,
  status: "done" | "failed",
  outputBytes: number | null,
  error: string | null,
): Promise<boolean> {
  const { data: claimed } = await supabaseAdmin
    .from("compress_jobs")
    .update({ status, output_bytes: outputBytes, error, updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "processing")
    .select("id, wallet");
  const row = claimed?.[0];
  if (!row) return false;
  if (status === "failed") await refundCompressCharge(id, row.wallet);
  return true;
}

export async function refundCompressCharge(id: string, wallet: string) {
  const note = compressLedgerNote(id);
  const { data: paid } = await supabaseAdmin
    .from("live_credit_ledger")
    .select("delta_txc")
    .eq("wallet", wallet)
    .eq("note", note)
    .eq("kind", "compress")
    .maybeSingle();
  const charged = paid ? -Number(paid.delta_txc) : 0;
  if (charged <= 0) return;
  // Unique index on (note, kind) rejects a second refund; ignore that error.
  await supabaseAdmin
    .from("live_credit_ledger")
    .insert({ wallet, delta_txc: charged, kind: "compress_refund", note });
}

/** Webhook entry: settle from the MediaConvert event. */
export async function settleCompressFromEvent(
  id: string,
  status: string,
  errorMessage: string | null | undefined,
) {
  if (!/^[a-f0-9]{24}$/.test(id)) return;
  if (status === "ERROR" || status === "CANCELED" || status === "CANCELLED") {
    await settleCompressJob(id, "failed", null, errorMessage ?? "Compression failed");
    return;
  }
  if (status !== "COMPLETE") return;
  const { data: row } = await supabaseAdmin
    .from("compress_jobs")
    .select("output_key")
    .eq("id", id)
    .maybeSingle();
  if (!row) return;
  const { headObject } = await import("./aws-s3.server");
  const meta = await headObject(process.env.AWS_S3_OUTPUT_BUCKET!, row.output_key).catch(() => null);
  if (!meta || meta.size < 100 * 1024) {
    await settleCompressJob(id, "failed", null, "The finished file came out empty — try again");
  } else {
    await settleCompressJob(id, "done", meta.size, null);
  }
}

/** Jobs stuck in "starting" this long never reached Amazon: fail and refund them. */
export const COMPRESS_STARTING_STALE_MS = 10 * 60_000;

/** Every-minute tick: fail + refund jobs that died between the claim and the Amazon start. */
export async function sweepStuckCompressJobs(now = Date.now()): Promise<number> {
  const cutoff = new Date(now - COMPRESS_STARTING_STALE_MS).toISOString();
  const { data: stuck } = await supabaseAdmin
    .from("compress_jobs")
    .update({ status: "failed", error: "Compression didn't start — you've been refunded", updated_at: new Date(now).toISOString() })
    .eq("status", "starting")
    .is("job_id", null)
    .lt("updated_at", cutoff)
    .select("id, wallet");
  for (const row of stuck ?? []) await refundCompressCharge(row.id, row.wallet);
  return stuck?.length ?? 0;
}
