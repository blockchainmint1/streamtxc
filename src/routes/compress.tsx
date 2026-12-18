import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { UploadSignInGate } from "@/components/UploadSignInGate";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { pollCompression } from "@/lib/compress-polling";
import {
  COMPRESS_PRESETS,
  MAX_COMPRESS_BYTES,
  type CompressPreset,
} from "@/lib/compress-rules";
import {
  createCompressUpload,
  deleteCompressJob,
  getCompressStatus,
  isCompressConfigured,
  listCompressJobs,
  startCompress,
} from "@/lib/compress.functions";
import { formatBytes } from "@/lib/fees";
import {
  AlertTriangle,
  Archive,
  Check,
  Download,
  FileVideo,
  Loader2,
  Trash2,
  X,
  Upload,
} from "lucide-react";
import { toast } from "sonner";

export const Route = createFileRoute("/compress")({
  head: () => ({
    meta: [
      { name: "twitter:card", content: "summary" },
      { property: "og:type", content: "website" },
      { property: "og:title", content: "Compress a video — streamTXC" },
      {
        property: "og:description",
        content:
          "Make a big video file smaller in your browser — no software to install. Pick a file, pick a size, download the smaller copy.",
      },
      { title: "Compress a video — streamTXC" },
      {
        name: "description",
        content:
          "Compress a video without installing anything. Upload a big file, choose 720p, 480p or 360p, and download a much smaller copy you can keep or upload.",
      },
    ],
  }),
  component: CompressPage,
});

type Stage = "idle" | "uploading" | "processing" | "done" | "failed";

interface StatusShape {
  status: string;
  percent?: number;
  downloadUrl: string | null;
  error: string | null;
  sourceBytes: number | null;
  outputBytes: number | null;
  preset: string;
  verdict: { savedBytes: number; savedPercent: number; worthIt: boolean } | null;
}

function putWithProgress(
  url: string,
  file: File,
  contentType: string,
  onProgress: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    xhr.setRequestHeader("content-type", contentType);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Upload failed — check your connection"));
    xhr.send(file);
  });
}

function CompressPage() {
  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main className="flex-1 mx-auto w-full max-w-3xl px-4 sm:px-6 py-10">
        <UploadSignInGate>
          <CompressTool />
        </UploadSignInGate>
      </main>
      <Footer />
    </div>
  );
}

function CompressTool() {
  const [file, setFile] = useState<File | null>(null);
  const [preset, setPreset] = useState<CompressPreset>("720p");
  const [stage, setStage] = useState<Stage>("idle");
  const [uploadPercent, setUploadPercent] = useState(0);
  const [jobPercent, setJobPercent] = useState(0);
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const [result, setResult] = useState<StatusShape | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recent, setRecent] = useState<Awaited<ReturnType<typeof listCompressJobs>>>([]);
  const [available, setAvailable] = useState(true);
  const pollRef = useRef<(() => void) | null>(null);
  const jobIdRef = useRef<string | null>(null);

  const makeUpload = useServerFn(createCompressUpload);
  const beginJob = useServerFn(startCompress);
  const checkJob = useServerFn(getCompressStatus);
  const recentJobs = useServerFn(listCompressJobs);
  const removeJob = useServerFn(deleteCompressJob);
  const configured = useServerFn(isCompressConfigured);

  useEffect(() => {
    let cancelled = false;
    configured()
      .then((r) => {
        if (!cancelled) setAvailable(r.configured);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [configured]);

  const loadRecent = useCallback(() => {
    recentJobs()
      .then((rows) => setRecent(rows))
      .catch(() => {});
  }, [recentJobs]);

  useEffect(() => {
    loadRecent();
  }, [loadRecent]);

  useEffect(() => {
    return () => {
      pollRef.current?.();
    };
  }, []);

  const stopPolling = () => {
    if (pollRef.current) {
      pollRef.current();
      pollRef.current = null;
    }
  };

  const poll = (id: string) => {
    stopPolling();
    pollRef.current = pollCompression<StatusShape>({
      check: async () => (await checkJob({ data: { id } })) as StatusShape | null,
      intervalMs: 5000,
      onStatus: (s) => {
        setStatusUnavailable(false);
        if (s.status === "done") {
          stopPolling();
          setJobPercent(100);
          setResult(s);
          setStage("done");
          loadRecent();
        } else if (s.status === "failed") {
          stopPolling();
          setError(s.error ?? "Compression failed");
          setStage("failed");
          loadRecent();
        } else {
          if (typeof s.percent === "number") setJobPercent(s.percent);
        }
      },
      onUnavailable: () => {
        setStatusUnavailable(true);
        loadRecent();
      },
    });
  };

  const run = async () => {
    if (!file) {
      toast.error("Pick a video file first");
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    setUploadPercent(0);
    setJobPercent(0);
    setStatusUnavailable(false);
    try {
      setStage("uploading");
      const up = await makeUpload({
        data: {
          sizeBytes: file.size,
          contentType: file.type || "video/mp4",
          name: file.name,
          preset,
        },
      });
      jobIdRef.current = up.id;
      await putWithProgress(up.url, file, file.type || "video/mp4", setUploadPercent);
      const started = await beginJob({ data: { id: up.id } });
      if (!started.jobId && !started.already) throw new Error("Could not start the compression");
      setStage("processing");
      poll(up.id);
    } catch (err) {
      stopPolling();
      setError(err instanceof Error ? err.message : "Something went wrong");
      setStage("failed");
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    stopPolling();
    jobIdRef.current = null;
    setFile(null);
    setResult(null);
    setError(null);
    setStage("idle");
    setStatusUnavailable(false);
    setUploadPercent(0);
    setJobPercent(0);
  };

  const remove = async (id: string) => {
    try {
      await removeJob({ data: { id } });
      if (jobIdRef.current === id) reset();
      loadRecent();
      toast.success("Deleted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete it");
    }
  };

  const tooBig = file ? file.size > MAX_COMPRESS_BYTES : false;
  const active = stage === "uploading" || stage === "processing";

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-mono">Compress a video</h1>
        <p className="text-sm text-muted-foreground mt-2 max-w-prose">
          Pick a big file, pick a size, and download a much smaller copy. Nothing to install —
          the file is sent to our transcoder, made smaller, and handed straight back to you. It is
          never published and never pinned to IPFS.
        </p>
      </div>

      {!available && (
        <div className="border border-border rounded-sm p-4 font-mono text-sm text-muted-foreground flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>Compression isn't available right now. Try again in a little while.</span>
        </div>
      )}

      {stage === "idle" || stage === "failed" ? (
        <div className="space-y-6">
          <label className="block border border-dashed border-border rounded-sm p-8 text-center cursor-pointer hover:border-primary/60 transition-colors">
            <input
              type="file"
              accept="video/*"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                setFile(f);
                setError(null);
              }}
            />
            {file ? (
              <div className="space-y-1">
                <FileVideo className="h-6 w-6 mx-auto text-primary" />
                <p className="font-mono text-sm break-all">{file.name}</p>
                <p className="text-xs text-muted-foreground">
                  {formatBytes(file.size)} · {file.type || "unknown type"}
                  {tooBig ? " · too big for this tool" : ""}
                </p>
              </div>
            ) : (
              <div className="space-y-1">
                <FileVideo className="h-6 w-6 mx-auto text-muted-foreground" />
                <p className="font-mono text-sm">Choose a video file</p>
                <p className="text-xs text-muted-foreground">
                  mp4 / mov / mkv / webm · up to {formatBytes(MAX_COMPRESS_BYTES)}
                </p>
              </div>
            )}
          </label>

          <div className="space-y-3">
            <p className="font-mono text-xs uppercase tracking-widest text-muted-foreground">
              Target size
            </p>
            <p className="text-xs text-muted-foreground">
              Price: about $2.50 in TXC per GB of original video (minimum $0.25), taken from your
              prepaid live balance when compression starts. If it fails, you get it back.
            </p>
            <div className="grid sm:grid-cols-3 gap-3">
              {(Object.keys(COMPRESS_PRESETS) as CompressPreset[]).map((key) => {
                const p = COMPRESS_PRESETS[key];
                const selected = preset === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setPreset(key)}
                    className={`text-left border rounded-sm p-3 transition-colors ${
                      selected
                        ? "border-primary bg-primary/5"
                        : "border-border hover:border-primary/40"
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-sm">{p.label}</span>
                      {selected && <Check className="h-4 w-4 text-primary" />}
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">{p.hint}</p>
                    <p className="text-[11px] text-muted-foreground/70 mt-2 font-mono">
                      {p.width}×{p.height}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {error && (
            <div className="border border-destructive/40 bg-destructive/5 rounded-sm p-3 font-mono text-sm text-destructive flex items-start gap-2">
              <X className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex flex-wrap gap-3">
            <Button onClick={run} disabled={!file || tooBig || busy || !available}>
              {busy ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" /> Starting…
                </>
              ) : (
                <>
                  <Archive className="h-4 w-4 mr-2" /> Compress it
                </>
              )}
            </Button>
            <Link to="/upload">
              <Button variant="outline">
                <FileVideo className="h-4 w-4 mr-2" /> Upload instead
              </Button>
            </Link>
          </div>
        </div>
      ) : null}

      {stage === "uploading" && (
        <div className="space-y-3 border border-border rounded-sm p-5">
          <p className="font-mono text-sm">
            Sending your file… {uploadPercent}%
          </p>
          <Progress value={uploadPercent} />
          <p className="text-xs text-muted-foreground">
            {file ? formatBytes(file.size) : ""} going up. Keep this tab open.
          </p>
        </div>
      )}

      {stage === "processing" && (
        <div className="space-y-3 border border-border rounded-sm p-5">
          <p className="font-mono text-sm flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" /> Making it smaller…
          </p>
          <Progress value={jobPercent} />
          {statusUnavailable && (
            <p role="status" className="text-xs text-muted-foreground">
              Couldn't refresh progress. Retrying automatically — no need to upload again.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            A big file can take a few minutes. We'll show the download as soon as it's ready.
          </p>
        </div>
      )}

      {stage === "done" && result && (
        <div className="space-y-4 border border-primary/40 bg-primary/5 rounded-sm p-5">
          <p className="font-mono text-sm flex items-center gap-2">
            <Check className="h-4 w-4 text-primary" /> Done
          </p>
          <div className="grid sm:grid-cols-3 gap-4 font-mono text-sm">
            <div>
              <p className="text-xs text-muted-foreground">Original</p>
              <p>{formatBytes(result.sourceBytes ?? 0)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Smaller copy</p>
              <p>{formatBytes(result.outputBytes ?? 0)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Saved</p>
              <p>{result.verdict ? `${result.verdict.savedPercent}%` : "—"}</p>
            </div>
          </div>
          {result.verdict && !result.verdict.worthIt && (
            <p className="text-xs text-muted-foreground">
              That one didn't come out smaller — your file was already tight. Keep the original.
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            {result.downloadUrl && (
              <a href={result.downloadUrl}>
                <Button>
                  <Download className="h-4 w-4 mr-2" /> Download the smaller copy
                </Button>
              </a>
            )}
            <Button variant="outline" onClick={reset}>
              Compress another
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            The link works for 15 minutes. Once you've downloaded it and checked it plays, you can
            delete the copy we're holding — and then let go of the big one on your computer.
          </p>
        </div>
      )}

      {recent.length > 0 && (
        <div className="space-y-3">
          <p className="font-mono text-xs uppercase tracking-widest text-muted-foreground">
            Recent compressions
          </p>
          <div className="border border-border rounded-sm divide-y divide-border">
            {recent.map((row) => (
              <div key={row.id} className="px-4 py-3 text-sm space-y-2">
              <div className="flex items-center gap-3">
                <span className="font-mono text-xs whitespace-nowrap">
                  {new Date(row.created_at).toLocaleString(undefined, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </span>
                <span
                  className="font-mono text-xs text-muted-foreground truncate flex-1"
                  title={row.id}
                >
                  {row.id}
                </span>
                <span className="font-mono text-xs text-muted-foreground">{row.preset}</span>
                <span className="font-mono text-xs text-muted-foreground">
                  {formatBytes(row.source_bytes ?? 0)} →{" "}
                  {row.output_bytes ? formatBytes(row.output_bytes) : row.status}
                </span>
                {row.status === "done" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      try {
                        const s = (await checkJob({ data: { id: row.id } })) as StatusShape | null;
                        if (s?.downloadUrl) window.location.href = s.downloadUrl;
                        else toast.error("That copy isn't ready yet");
                      } catch {
                        toast.error("Could not open that one");
                      }
                    }}
                  >
                    <Download className="h-3.5 w-3.5 mr-1" /> Get
                  </Button>
                ) : null}
                {row.status === "done" ? (
                  <Button size="sm" asChild>
                    <Link to="/upload" search={{ compress: row.id }}>
                      <Upload className="h-3.5 w-3.5 mr-1" /> Send to upload
                    </Link>
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" onClick={() => remove(row.id)}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
              {row.status !== "done" && row.status !== "failed" ? (
                <RowProgress
                  id={row.id}
                  check={checkJob}
                  onFinished={loadRecent}
                />
              ) : null}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function RowProgress({
  id,
  check,
  onFinished,
}: {
  id: string;
  check: (args: { data: { id: string } }) => Promise<unknown>;
  onFinished: () => void;
}) {
  const [pct, setPct] = useState<number | null>(null);
  const finishedRef = useRef(onFinished);
  finishedRef.current = onFinished;
  useEffect(() => {
    return pollCompression<StatusShape>({
      check: async () => (await check({ data: { id } })) as StatusShape | null,
      intervalMs: 10000,
      onStatus: (s) => {
        if (s.status === "done" || s.status === "failed") {
          finishedRef.current();
          return;
        }
        if (typeof s.percent === "number") setPct(s.percent);
      },
      onUnavailable: () => {},
    });
  }, [id, check]);
  return (
    <div className="flex items-center gap-3">
      <Progress value={pct ?? 0} className="h-2 flex-1" />
      <span className="font-mono text-xs text-muted-foreground w-12 text-right">
        {pct === null ? "…" : `${Math.round(pct)}%`}
      </span>
    </div>
  );
}
