import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { setLiveStreamListed } from "@/lib/livestream.functions";
import { useServerFn } from "@tanstack/react-start";
import { getRestreamChannelStatus, listRestreamDestinations } from "@/lib/restream.functions";
import { listLivePushSites } from "@/lib/live-push.functions";
import { RESTREAM_PRESETS, type RestreamPlatform } from "@/lib/restream-rules";

/** Shows which saved destinations are switched on for the current stream. */
export function StreamActiveDestinations({ stream }: { stream?: { id: string; listed?: boolean | null } | null } = {}) {
  const qc = useQueryClient();
  const setListed = useServerFn(setLiveStreamListed);
  const [listed, setLocal] = useState(stream?.listed !== false);
  const [busy, setBusy] = useState(false);
  const list = useServerFn(listRestreamDestinations);
  const listWeb = useServerFn(listLivePushSites);
  const dest = useQuery({ queryKey: ["restream", "all"], queryFn: () => list({ data: {} }) });
  const chanFn = useServerFn(getRestreamChannelStatus);
  const chan = useQuery({ queryKey: ["restream", "channel"], queryFn: () => chanFn(), refetchInterval: 30_000, retry: false });
  const web = useQuery({ queryKey: ["live-push", "all"], queryFn: () => listWeb({ data: {} }), retry: false });

  if (dest.isLoading || web.isLoading) return null;

  // Match ticked destinations against what Amazon is actually configured to send.
  const known = chan.data?.known === true;
  const left = [...(chan.data?.urls ?? [])];
  const take = (url: string) => { const i = left.indexOf(url); if (i < 0) return false; left.splice(i, 1); return true; };
  const on: { key: string; name: string; sub: string; pending?: boolean }[] = [
    ...(dest.data?.destinations ?? [])
      .filter((r: any) => r.enabled)
      .map((r: any) => ({ key: `d${r.id}`, name: r.name, sub: RESTREAM_PRESETS[r.platform as RestreamPlatform]?.label ?? r.platform, pending: known && !take(r.server_url) })),
    ...(web.data?.sites ?? [])
      .filter((s: any) => s.enabled)
      .map((s: any) => ({ key: `w${s.id}`, name: s.name, sub: "website" })),
  ];
  const stale = known ? left.map((u, i) => { let h = u; try { h = new URL(u).hostname; } catch { /* raw */ } return { key: `x${i}`, host: h }; }) : [];
  const anyPending = on.some((d) => d.pending);

  return (
    <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
      <span className="font-mono text-[11px] text-muted-foreground">going to:</span>
      <span className="font-mono text-[11px] border border-border rounded-sm px-1.5 py-0.5">streamTXC</span>
      {stream && (
        <button
          type="button"
          disabled={busy}
          aria-pressed={listed}
          title="Click to switch whether this stream shows on the public streamtxc.com/live page"
          onClick={async () => {
            setBusy(true);
            try { await setListed({ data: { id: stream.id, listed: !listed } }); setLocal(!listed); qc.invalidateQueries(); }
            catch (e) { toast.error(e instanceof Error ? e.message : "Couldn't change that."); }
            finally { setBusy(false); }
          }}
          className={`font-mono text-[11px] border rounded-sm px-1.5 py-0.5 ${listed ? "border-border" : "border-dashed border-muted-foreground text-muted-foreground line-through"}`}
        >
          streamTXC.com/live {listed ? "· on" : "· off"}
        </button>
      )}
      {on.length === 0 ? (
        <span className="font-mono text-[11px] text-muted-foreground">only — no extra destinations on</span>
      ) : (
        on.map((d) => (
          <span
            key={d.key}
            title={d.pending ? "Ticked, but Amazon isn't sending here yet. Stop the stream, then apply destinations." : undefined}
            className={`font-mono text-[11px] border rounded-sm px-1.5 py-0.5 ${d.pending ? "border-dashed border-destructive text-destructive" : "border-border"}`}
          >
            {d.name} <span className={d.pending ? "" : "text-muted-foreground"}>· {d.pending ? "not sending yet" : d.sub}</span>
          </span>
        ))
      )}
      {stale.map((x) => (
        <span key={x.key} title="Amazon is still sending here, though it's no longer ticked. It changes next time the channel is off and destinations are applied." className="font-mono text-[11px] border border-dashed border-primary rounded-sm px-1.5 py-0.5">
          {x.host} <span className="text-muted-foreground">· still sending</span>
        </span>
      ))}
      {anyPending && (
        <span className="basis-full font-mono text-[11px] text-destructive">
          Some ticked destinations aren't set up in Amazon yet. They can only be added while the channel is off.
        </span>
      )}
    </div>
  );
}
