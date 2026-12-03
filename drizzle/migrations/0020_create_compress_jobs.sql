CREATE TABLE public.compress_jobs (
  id text PRIMARY KEY,
  wallet text NOT NULL,
  preset text NOT NULL,
  content_type text,
  source_key text NOT NULL,
  output_key text NOT NULL,
  source_bytes bigint,
  output_bytes bigint,
  status text NOT NULL DEFAULT 'uploading',
  job_id text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX compress_jobs_wallet_idx ON public.compress_jobs (wallet);

GRANT ALL ON public.compress_jobs TO service_role;

ALTER TABLE public.compress_jobs ENABLE ROW LEVEL SECURITY;