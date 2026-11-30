CREATE TABLE public.email_send_claims (idempotency_key text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
GRANT ALL ON public.email_send_claims TO service_role;
ALTER TABLE public.email_send_claims ENABLE ROW LEVEL SECURITY;