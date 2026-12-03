REVOKE ALL ON public.compress_jobs FROM anon, authenticated;
GRANT ALL ON public.compress_jobs TO service_role;