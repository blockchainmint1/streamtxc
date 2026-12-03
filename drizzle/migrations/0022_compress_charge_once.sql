CREATE UNIQUE INDEX IF NOT EXISTS live_credit_ledger_compress_once
  ON public.live_credit_ledger (note, kind)
  WHERE kind IN ('compress', 'compress_refund');