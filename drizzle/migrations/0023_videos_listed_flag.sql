ALTER TABLE public.videos ADD COLUMN IF NOT EXISTS listed boolean NOT NULL DEFAULT true;
UPDATE public.videos v SET listed = false
  FROM public.live_streams s
  WHERE v.live_stream_id = s.id AND s.listed = false;
CREATE INDEX IF NOT EXISTS videos_listed_idx ON public.videos (listed) WHERE listed = false;