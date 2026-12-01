import { useLiveFeedFresh } from "@/lib/use-live-fresh";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { supabase } from "@/integrations/supabase/client";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { Radio, Eye } from "lucide-react";
import { useLiveViewerCount } from "@/hooks/useLiveViewerCount";

export const Route = createFileRoute("/live/")({
  head: () => ({
    meta: [
      { name: "twitter:card", content: "summary" },
      { title: "Live — streamTXC" },
      {
        name: "description",
        content:
          "Watch live broadcasts on streamTXC. Every stream is auto-archived and stamped on the TEXITcoin chain when it ends.",
      },
      { property: "og:title", content: "Live on streamTXC" },
      { property: "og:description", content: "Watch live streams on streamTXC — auto-archived and on-chain." },
      { property: "og:url", content: "https://streamtxc.com/live" },
      { property: "og:type", content: "video.other" },
    ],
    links: [{ rel: "canonical", href: "https://streamtxc.com/live" }],
  }),
  component: LivePage,
});

interface Stream {
  id: string;
  title: string;
  description: string | null;
  thumbnail_cid: string | null;
  hls_url: string | null;
  status: string;
  started_at: string | null;
  archive_video_cid?: string | null;
}

function LivePage() {
  const [active, setActive] = useState<Stream[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [recent, setRecent] = useState<Stream[]>([]);

  useEffect(() => {
    let cancelled = false;
    async function refresh() {
      const { data: activeRows } = await supabase
        .from("live_streams")
        .select("id,title,description,thumbnail_cid,hls_url,status,started_at")
        .eq("listed", true)
        .in("status", ["starting", "live"])
        .order("started_at", { ascending: false, nullsFirst: false });
      const { data: past } = await supabase
        .from("live_streams")
        .select("id,title,description,thumbnail_cid,hls_url,status,started_at,archive_video_cid")
        .eq("listed", true)
        .in("status", ["ended", "archived"])
        .order("ended_at", { ascending: false, nullsFirst: false })
        .limit(10);
      if (cancelled) return;
      setActive((activeRows ?? []) as Stream[]);
      setRecent((past ?? []) as Stream[]);
      setLoaded(true);
    }
    refresh();

    const ch = supabase
      .channel("live-page")
      .on("postgres_changes", { event: "*", schema: "public", table: "live_streams" }, () => refresh())
      .subscribe();

    return () => {
      cancelled = true;
      supabase.removeChannel(ch);
    };
  }, []);

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main className="flex-1 mx-auto max-w-7xl w-full px-6 py-8">
        <div className="font-mono text-xs text-primary mb-2">[ LIVE ]</div>

        {!loaded && <div className="font-mono text-muted-foreground">loading…</div>}

        {loaded && active.length === 0 && (
          <div className="border border-border rounded-sm p-12 bg-card text-center">
            <Radio className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
            <h1 className="text-2xl font-bold mb-2">Nothing live right now</h1>
            <p className="text-muted-foreground font-mono text-sm">
              Check back soon — this page will auto-update the moment a stream goes live.
            </p>
          </div>
        )}

        {loaded && active.length > 0 && (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {active.map((s) => <LiveCard key={s.id} stream={s} />)}
          </div>
        )}

        {recent.length > 0 && (
          <section className="mt-16">
            <div className="font-mono text-xs text-primary mb-3">[ PAST STREAMS ]</div>
            <ul className="space-y-2">
              {recent.map((s) => (
                <li key={s.id} className="border border-border rounded-sm p-3 bg-card flex items-center justify-between gap-4">
                  <div>
                    <div className="font-medium">{s.title}</div>
                    <div className="font-mono text-xs text-muted-foreground">
                      {s.status} · {new Date(s.started_at ?? "").toLocaleString()}
                    </div>
                  </div>
                  {s.archive_video_cid && (
                    <Link
                      to="/v/$cid"
                      params={{ cid: s.archive_video_cid }}
                      className="shrink-0 font-mono text-xs text-primary border border-primary/50 rounded-sm px-3 py-1.5 hover:bg-primary/10"
                    >
                      watch replay →
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
      <Footer />
    </div>
  );
}

function LiveCard({ stream }: { stream: Stream }) {
  const viewers = useLiveViewerCount(stream.id);
  const feedFresh = useLiveFeedFresh(stream.id, stream.status === "live");
  const thumb = stream.thumbnail_cid ? `/api/stream/${stream.thumbnail_cid}` : null;
  return (
    <Link
      to="/live/$streamId"
      params={{ streamId: stream.id }}
      className="group border border-border rounded-sm bg-card overflow-hidden hover:border-primary transition-colors"
    >
      <div className="aspect-video bg-black relative">
        {stream.hls_url && stream.status === "live" && feedFresh ? (
          <LivePreview src={stream.hls_url} poster={thumb ?? undefined} />
        ) : thumb ? (
          <img src={thumb} alt="" className="w-full h-full object-cover" loading="lazy" />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-muted-foreground">
            <Radio className="h-8 w-8" />
          </div>
        )}
        <div className="absolute top-2 left-2 inline-flex items-center gap-1.5 rounded-sm bg-red-500/95 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full rounded-full bg-white opacity-75 animate-ping" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-white" />
          </span>
          LIVE
        </div>
        <div className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-sm bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white">
          <Eye className="h-3 w-3" />
          {viewers.toLocaleString()}
        </div>
      </div>
      <div className="p-3">
        <div className="font-medium truncate group-hover:text-primary">{stream.title}</div>
        {stream.description && (
          <div className="text-xs text-muted-foreground line-clamp-2 mt-1">{stream.description}</div>
        )}
      </div>
    </Link>
  );
}

function LivePreview({ src, poster }: { src: string; poster?: string }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let hls: Hls | null = null;

    if (Hls.isSupported() && src.endsWith(".m3u8")) {
      hls = new Hls({
        enableWorker: true,
        maxBufferLength: 20,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 6,
        lowLatencyMode: false,
        startPosition: -1,
        capLevelToPlayerSize: true,
      });
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        // Pin to the lowest rendition to minimize bandwidth on the grid.
        if (hls && hls.levels.length > 0) hls.currentLevel = 0;
      });
    } else {
      video.src = src;
    }

    // Snap forward only if we're way behind (stale EVENT-manifest history).
    // Never chase the absolute edge — seeking past the buffered range on
    // every manifest refresh is what made playback stutter.
    const usingHlsJs = Hls.isSupported() && src.endsWith(".m3u8");
    const snapToLive = () => {
      if (usingHlsJs) return;
      try {
        if (video.seekable && video.seekable.length > 0) {
          const end = video.seekable.end(video.seekable.length - 1);
          if (isFinite(end) && end - video.currentTime > 30) {
            video.currentTime = Math.max(0, end - 12);
          }
        }
      } catch {}
    };
    const tryPlay = () => {
      snapToLive();
      video.play().catch(() => {});
    };
    video.addEventListener("loadedmetadata", tryPlay);
    video.addEventListener("durationchange", snapToLive);
    tryPlay();

    return () => {
      video.removeEventListener("loadedmetadata", tryPlay);
      video.removeEventListener("durationchange", snapToLive);
      if (hls) hls.destroy();
      video.removeAttribute("src");
      video.load();
    };
  }, [src]);

  return (
    <video
      ref={videoRef}
      className="w-full h-full object-cover"
      muted
      playsInline
      autoPlay
      disablePictureInPicture
      poster={poster}
    />
  );
}
