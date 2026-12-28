CREATE FUNCTION public.record_retire_data_key(target_space_id uuid, target_dek_id uuid)
RETURNS TABLE(retired boolean, waiting bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  already_retired boolean;
BEGIN
  IF target_space_id IS DISTINCT FROM nullif(current_setting('app.space_id', true), '')::uuid THEN
    RAISE EXCEPTION 'data key retirement requires the bound space' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.membership m
    WHERE m.space_id = target_space_id
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND m.permission = 'write'
  ) THEN
    RAISE EXCEPTION 'data key retirement requires write permission in the bound space'
      USING ERRCODE = '42501';
  END IF;

  SELECT k.retired_at IS NOT NULL INTO already_retired
  FROM public.secret_dek k WHERE k.space_id = target_space_id AND k.id = target_dek_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT
    (SELECT count(*) FROM public.config_secret WHERE space_id = target_space_id AND dek_id = target_dek_id)
    + (SELECT count(*) FROM public.config_value WHERE space_id = target_space_id AND dek_id = target_dek_id)
  INTO waiting;
  retired := already_retired OR waiting = 0;
  IF NOT already_retired AND waiting = 0 THEN
    UPDATE public.secret_dek SET retired_at = now()
    WHERE space_id = target_space_id AND id = target_dek_id;
  END IF;
  RETURN NEXT;
END
$function$;
--> statement-breakpoint
ALTER FUNCTION public.record_retire_data_key(uuid, uuid) OWNER TO record_owner;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.record_retire_data_key(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.record_retire_data_key(uuid, uuid) TO record_actor;
