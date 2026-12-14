-- Project photo analysis (multimedia pipeline, specs S4/S7/S10).
-- Asynchronous Anthropic vision analysis of the `baja` images of a project,
-- following the publication-generation pattern: durable job row, service-only
-- SECURITY DEFINER RPCs, leases recovered by the next claim, no network calls
-- inside these transactions. No scheduler is enabled by this migration.
--
-- Hardening (T9): per-user daily quota inside start(), stale active jobs are failed
-- by the next start instead of blocking it with a conflict, completed batches of a
-- failed job are carried over to a new start with the same files, and provider
-- diagnostics are kept in the worker-only batch_state (never readable by clients).
--
-- Worker access is RPC-only: service_role has no direct table privileges.
-- The browser only reads (RLS + column grants) and never writes.
begin;

-- Storage-backed rows: `{owner uid}/proyectos/{projectId}` inside the user-media
-- bucket. NAS rows keep nas_base_path; exactly one of the two is expected.
alter table public.project_photos add column if not exists storage_base_path text;

-- project_photos.project_id has no index today (analysis, archive and the existing
-- project_photos_project_id_fkey ON DELETE CASCADE all filter by it).
create index if not exists project_photos_project_id_idx
  on public.project_photos (project_id);

-- Retry-safe inserts: one Storage row per (project, folder, file). Legacy NAS rows
-- have storage_base_path null and are outside this index.
create unique index if not exists project_photos_storage_file_uidx
  on public.project_photos (project_id, storage_base_path, filename)
  where storage_base_path is not null;

create table public.project_photo_analysis_jobs (
  id uuid primary key default gen_random_uuid(),
  project_id bigint not null references public.projects(id) on delete cascade,
  -- Project owner: the Storage folder and the resulting rows belong to this uid
  -- even when an admin requested the analysis on the owner's behalf (S10).
  owner_id uuid not null,
  requested_by uuid not null,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed')),
  requested_model text not null,
  storage_base_path text not null,
  -- Ordered file stems (no extension); each maps to {storage_base_path}/baja/{stem}.jpg.
  files jsonb not null check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) between 1 and 100),
  batch_size smallint not null default 8 check (batch_size between 1 and 12),
  -- Browser-visible progress: { phase, total, processed, batchesTotal, batchesDone }.
  progress jsonb not null default '{}'::jsonb,
  -- Worker-only checkpoint (per-batch results, tag candidates, heroica, description)
  -- and, once a job has failed for good, `diagnostic` (provider status/reason).
  -- Not readable by the browser (column grants below). Kept on failure so a new start
  -- with the same files resumes from the completed batches.
  batch_state jsonb not null default '{}'::jsonb,
  result jsonb,
  error_code text check (error_code in (
    'provider_unavailable', 'provider_refusal', 'provider_rejected', 'provider_auth',
    'invalid_response', 'image_unavailable', 'image_too_large',
    'description_failed', 'project_changed', 'lease_expired', 'internal_error'
  )),
  error text check (length(error) <= 300),
  step_attempts smallint not null default 0 check (step_attempts between 0 and 9),
  lease_token uuid,
  lease_until timestamptz,
  available_at timestamptz not null default clock_timestamp(),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  check ((status = 'succeeded') = (result is not null)),
  check (status <> 'failed' or error_code is not null)
);
create unique index project_photo_analysis_one_active_project
  on public.project_photo_analysis_jobs (project_id) where status in ('queued', 'running');
create index project_photo_analysis_project_history
  on public.project_photo_analysis_jobs (project_id, created_at desc);
-- Quota window lookups (requested_by, last 24 h).
create index project_photo_analysis_requester_recent
  on public.project_photo_analysis_jobs (requested_by, created_at desc);

alter table public.project_photo_analysis_jobs enable row level security;
revoke all on public.project_photo_analysis_jobs from public, anon, authenticated, service_role;
-- Column grant: `select *` is rejected on purpose; clients must name these columns.
-- Excludes batch_state, lease_token, lease_until, step_attempts, available_at.
grant select (id, project_id, owner_id, requested_by, status, requested_model,
  storage_base_path, files, progress, result, error_code, error,
  created_at, updated_at, completed_at)
  on public.project_photo_analysis_jobs to authenticated;

create function public.project_photo_analysis_can_read(p_owner uuid, p_requester uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and (
    auth.uid() = p_owner or auth.uid() = p_requester
    or exists (select 1 from public."userData" u where u.uid = auth.uid() and u.role = 'admin')
  );
$$;
revoke all on function public.project_photo_analysis_can_read(uuid, uuid) from public, anon, authenticated;
grant execute on function public.project_photo_analysis_can_read(uuid, uuid) to authenticated;

-- No insert/update/delete policies: only the service-only RPCs below write.
create policy project_photo_analysis_jobs_read on public.project_photo_analysis_jobs
  for select to authenticated using (public.project_photo_analysis_can_read(owner_id, requested_by));

-- Internal helper (not executable by any API role).
create function public.project_photo_analysis_summary(p_job uuid)
returns jsonb language sql volatile security definer set search_path = '' as $$
  select jsonb_build_object(
    'jobId', j.id, 'projectId', j.project_id::text, 'status', j.status,
    'total', jsonb_array_length(j.files), 'updatedAt', j.updated_at
  ) from public.project_photo_analysis_jobs j where j.id = p_job;
$$;

-- Enqueue. Rights (owner or admin), file validation, the daily quota and the
-- one-active-job rule share one transaction (project row locked first).
--   * An active job for the same files is returned as is (reused, not counted).
--   * An active job for different files that made no progress for longer than its
--     lease plus a margin (4 min since updated_at, lease expired for 1 min) is failed
--     as `lease_expired` and replaced; a live one still answers `conflict`.
--   * Non-admin requesters may start p_daily_limit jobs per rolling 24 h
--     (`quota_exceeded`); admins are exempt.
--   * A new job for the same files and batch size as a recent failed one (same
--     project, last 24 h, not project_changed) resumes from its completed batches.
create function public.project_photo_analysis_start(
  p_actor uuid, p_project bigint, p_files jsonb, p_model text, p_batch_size integer,
  p_daily_limit integer default 10
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_admin boolean;
  v_job public.project_photo_analysis_jobs%rowtype;
  v_batch integer := coalesce(p_batch_size, 8);
  v_limit integer := coalesce(p_daily_limit, 10);
  v_count integer;
  v_carry jsonb;
  v_done integer := 0;
  v_total integer;
begin
  if p_actor is null or p_project is null or p_project <= 0 or p_files is null
    or jsonb_typeof(p_files) <> 'array' or jsonb_array_length(p_files) not between 1 and 100
    or p_model is null or p_model !~ '^claude-[a-zA-Z0-9._:-]{1,113}$'
    or v_batch not between 1 and 12 or v_limit not between 1 and 10000 then
    raise exception 'invalid_request';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_files) f
    where jsonb_typeof(f) <> 'string' or (f #>> '{}') !~ '^[A-Za-z0-9_-]{1,120}$'
  ) or (select count(distinct f #>> '{}') from jsonb_array_elements(p_files) f) <> jsonb_array_length(p_files) then
    raise exception 'invalid_request';
  end if;
  v_total := jsonb_array_length(p_files);

  select p."user" into v_owner from public.projects p where p.id = p_project for update;
  if not found then raise exception 'forbidden'; end if;
  v_admin := exists (select 1 from public."userData" u where u.uid = p_actor and u.role = 'admin');
  if v_owner is distinct from p_actor and not v_admin then raise exception 'forbidden'; end if;
  if v_owner is null then raise exception 'invalid_project'; end if;

  select * into v_job from public.project_photo_analysis_jobs
    where project_id = p_project and status in ('queued', 'running') for update;
  if found then
    if v_job.files = p_files then
      return public.project_photo_analysis_summary(v_job.id) || jsonb_build_object('reused', true);
    end if;
    if v_job.updated_at < clock_timestamp() - interval '240 seconds'
      and (v_job.lease_until is null or v_job.lease_until < clock_timestamp() - interval '60 seconds') then
      -- Stale: the batch_state stays (hidden) so a later start with those files can resume.
      update public.project_photo_analysis_jobs set status = 'failed', error_code = 'lease_expired',
        error = 'El análisis anterior no ha avanzado y se ha cancelado.',
        lease_token = null, lease_until = null, completed_at = clock_timestamp(), updated_at = clock_timestamp()
        where id = v_job.id;
    else
      raise exception 'conflict';
    end if;
  end if;

  if not v_admin then
    -- Serializes concurrent starts of the same user (different projects) so the count
    -- below cannot be raced. Lock order: project row, then this advisory lock.
    perform pg_advisory_xact_lock(hashtextextended('project_photo_analysis_quota:' || p_actor::text, 0));
    select count(*) into v_count from public.project_photo_analysis_jobs
      where requested_by = p_actor and created_at > clock_timestamp() - interval '24 hours';
    if v_count >= v_limit then raise exception 'quota_exceeded'; end if;
  end if;

  select j.batch_state - 'diagnostic' - 'descriptionAttempts' - 'descriptionFeedback' into v_carry
    from public.project_photo_analysis_jobs j
    where j.project_id = p_project and j.status = 'failed' and j.files = p_files and j.batch_size = v_batch
      and j.error_code is distinct from 'project_changed'
      and j.completed_at > clock_timestamp() - interval '24 hours'
      and jsonb_typeof(j.batch_state -> 'photos') = 'array'
      and jsonb_typeof(j.batch_state -> 'nextBatch') = 'number'
    order by j.completed_at desc limit 1;
  if v_carry is not null then
    v_done := least(((v_total + v_batch - 1) / v_batch), (v_carry ->> 'nextBatch')::integer);
  end if;

  insert into public.project_photo_analysis_jobs(
    project_id, owner_id, requested_by, requested_model, storage_base_path, files, batch_size, batch_state, progress
  ) values (
    p_project, v_owner, p_actor, p_model, v_owner::text || '/proyectos/' || p_project::text, p_files, v_batch,
    coalesce(v_carry, '{}'::jsonb),
    jsonb_build_object('phase', 'queued', 'total', v_total, 'processed', least(v_total, v_done * v_batch),
      'batchesTotal', ((v_total + v_batch - 1) / v_batch), 'batchesDone', v_done)
  ) returning * into v_job;
  return public.project_photo_analysis_summary(v_job.id)
    || jsonb_build_object('reused', false, 'resumedBatches', v_done);
end;
$$;

-- Claim one step of one job. A step is one batch, the tag consolidation, or the
-- editorial description; the worker checkpoints after each and re-wakes itself.
create function public.project_photo_analysis_claim()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job public.project_photo_analysis_jobs%rowtype;
  v_owner uuid;
  v_found boolean;
begin
  for i in 1..20 loop
    select * into v_job from public.project_photo_analysis_jobs
      where status in ('queued', 'running') and available_at <= clock_timestamp()
        and (lease_until is null or lease_until <= clock_timestamp())
      order by updated_at, id limit 1 for update skip locked;
    v_found := found;
    exit when not v_found;
    v_owner := null;
    select p."user" into v_owner from public.projects p where p.id = v_job.project_id;
    if v_owner is distinct from v_job.owner_id then
      update public.project_photo_analysis_jobs set status = 'failed', error_code = 'project_changed',
        error = 'El proyecto se ha eliminado o ha cambiado de propietario.', batch_state = '{}'::jsonb,
        lease_token = null, lease_until = null, completed_at = clock_timestamp(), updated_at = clock_timestamp()
        where id = v_job.id;
      continue;
    end if;
    -- A lease that expired means a worker died mid-step: bounded number of takeovers.
    if v_job.lease_until is not null and v_job.step_attempts >= 3 then
      update public.project_photo_analysis_jobs set status = 'failed', error_code = 'lease_expired',
        error = 'El análisis ha agotado el tiempo disponible.',
        lease_token = null, lease_until = null, completed_at = clock_timestamp(), updated_at = clock_timestamp()
        where id = v_job.id;
      continue;
    end if;
    update public.project_photo_analysis_jobs set status = 'running', step_attempts = step_attempts + 1,
      lease_token = gen_random_uuid(), lease_until = clock_timestamp() + interval '180 seconds',
      updated_at = clock_timestamp()
      where id = v_job.id returning * into v_job;
    return jsonb_build_object(
      'jobId', v_job.id, 'leaseToken', v_job.lease_token, 'projectId', v_job.project_id::text,
      'ownerId', v_job.owner_id, 'storageBasePath', v_job.storage_base_path, 'files', v_job.files,
      'batchSize', v_job.batch_size, 'model', v_job.requested_model, 'attempt', v_job.step_attempts,
      'state', v_job.batch_state, 'progress', v_job.progress);
  end loop;
  return null;
end;
$$;

-- Persist a finished step and release the lease. Fenced by the lease token.
create function public.project_photo_analysis_checkpoint(
  p_job uuid, p_token uuid, p_state jsonb, p_progress jsonb
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_state is null or jsonb_typeof(p_state) <> 'object'
    or p_progress is null or jsonb_typeof(p_progress) <> 'object' then
    raise exception 'invalid_request';
  end if;
  update public.project_photo_analysis_jobs set batch_state = p_state, progress = p_progress,
    step_attempts = 0, lease_token = null, lease_until = null,
    available_at = clock_timestamp(), updated_at = clock_timestamp()
    where id = p_job and lease_token = p_token and status = 'running';
  return found;
end;
$$;

-- Step failure: retryable ones release the lease with backoff until the step has
-- used its three attempts; everything else fails the job. The backoff is
-- 15 s x attempt, raised to p_delay_seconds (provider retry-after) and capped at 60 s.
-- A permanent failure keeps the completed batches (hidden batch_state) for a resume
-- and stores p_diagnostic (provider status/reason; never exposed to clients) next to them.
create function public.project_photo_analysis_fail(
  p_job uuid, p_token uuid, p_code text, p_message text, p_retry boolean,
  p_diagnostic jsonb default null, p_delay_seconds integer default null
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_job public.project_photo_analysis_jobs%rowtype;
  v_diagnostic jsonb;
begin
  if p_code is null or p_code not in (
    'provider_unavailable', 'provider_refusal', 'provider_rejected', 'provider_auth',
    'invalid_response', 'image_unavailable', 'image_too_large',
    'description_failed', 'project_changed', 'internal_error'
  ) then raise exception 'invalid_request'; end if;
  v_diagnostic := case when jsonb_typeof(p_diagnostic) = 'object' and length(p_diagnostic::text) <= 2000
    then p_diagnostic else null end;
  select * into v_job from public.project_photo_analysis_jobs
    where id = p_job and lease_token = p_token and status = 'running' for update;
  if not found then return false; end if;
  if coalesce(p_retry, false) and v_job.step_attempts < 3 then
    update public.project_photo_analysis_jobs set lease_token = null, lease_until = null,
      available_at = clock_timestamp() + make_interval(secs =>
        least(60, greatest(coalesce(p_delay_seconds, 0), 15 * v_job.step_attempts))),
      updated_at = clock_timestamp() where id = p_job;
  else
    update public.project_photo_analysis_jobs set status = 'failed', error_code = p_code,
      error = left(coalesce(nullif(btrim(p_message), ''), 'No se ha podido completar el análisis.'), 300),
      batch_state = case
        when p_code = 'project_changed' then '{}'::jsonb
        when v_diagnostic is null then v_job.batch_state
        else v_job.batch_state || jsonb_build_object('diagnostic', v_diagnostic) end,
      lease_token = null, lease_until = null,
      completed_at = clock_timestamp(), updated_at = clock_timestamp() where id = p_job;
  end if;
  return true;
end;
$$;

create function public.project_photo_analysis_text_array(p_value jsonb)
returns text[] language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(p_value) = 'array'
    then coalesce(array(select jsonb_array_elements_text(p_value)), '{}'::text[])
    else '{}'::text[] end;
$$;

-- Final write: project_photos rows and the job result commit atomically, so a
-- failed or replayed completion can never leave rows without a succeeded job
-- (or the reverse). Replays upsert on (project_id, storage_base_path, filename).
create function public.project_photo_analysis_complete(
  p_job uuid, p_token uuid, p_result jsonb
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_job public.project_photo_analysis_jobs%rowtype;
  v_owner uuid;
  v_project bigint;
begin
  -- Lock order matches start(): project first, then job, so a concurrent start or
  -- project delete cannot deadlock with completion.
  select j.project_id into v_project from public.project_photo_analysis_jobs j where j.id = p_job;
  if not found then return false; end if;
  select p."user" into v_owner from public.projects p where p.id = v_project for share;
  select * into v_job from public.project_photo_analysis_jobs
    where id = p_job and lease_token = p_token and status = 'running' for update;
  if not found then return false; end if;
  if v_owner is distinct from v_job.owner_id then
    update public.project_photo_analysis_jobs set status = 'failed', error_code = 'project_changed',
      error = 'El proyecto se ha eliminado o ha cambiado de propietario.', batch_state = '{}'::jsonb,
      lease_token = null, lease_until = null, completed_at = clock_timestamp(), updated_at = clock_timestamp()
      where id = p_job;
    return false;
  end if;
  if p_result is null or jsonb_typeof(p_result) <> 'object'
    or coalesce(btrim(p_result->>'descripcion'), '') = ''
    or jsonb_typeof(p_result->'tags') is distinct from 'array'
    or jsonb_typeof(p_result->'foto_tags') is distinct from 'array'
    or jsonb_array_length(p_result->'foto_tags') <> jsonb_array_length(v_job.files)
    or (select count(*) from jsonb_array_elements(p_result->'foto_tags') f where f->>'rating' = 'heroica') <> 1
    or exists (select 1 from jsonb_array_elements(p_result->'foto_tags') f
      where coalesce(f->>'rating', '') not in ('heroica', 'principal', 'apoyo')
        or coalesce(f->>'filename', '') = '' or coalesce(f->>'supabase_url', '') = '')
    or (select count(distinct f->>'filename') from jsonb_array_elements(p_result->'foto_tags') f)
      <> jsonb_array_length(v_job.files)
    or exists (select 1 from jsonb_array_elements(p_result->'foto_tags') f
      where not (f->>'filename') in (select (s #>> '{}') || '.jpg' from jsonb_array_elements(v_job.files) s))
  then raise exception 'invalid_response'; end if;

  insert into public.project_photos(
    project_id, filename, description, rating, storage_base_path, supabase_url,
    iluminacion, tipo_plano, atmosfera_mood, materiales_visibles, elementos_arquitectonicos
  )
  select v_job.project_id, f->>'filename', f->>'descripcion_corta',
    case f->>'rating' when 'heroica' then 10 when 'principal' then 7 else null end,
    v_job.storage_base_path, f->>'supabase_url',
    public.project_photo_analysis_text_array(f->'iluminacion'),
    public.project_photo_analysis_text_array(f->'tipo_plano'),
    public.project_photo_analysis_text_array(f->'atmosfera_mood'),
    public.project_photo_analysis_text_array(f->'materiales_visibles'),
    public.project_photo_analysis_text_array(f->'elementos_arquitectonicos')
  from jsonb_array_elements(p_result->'foto_tags') f
  on conflict (project_id, storage_base_path, filename) where storage_base_path is not null
  do update set description = excluded.description, rating = excluded.rating,
    supabase_url = excluded.supabase_url, iluminacion = excluded.iluminacion,
    tipo_plano = excluded.tipo_plano, atmosfera_mood = excluded.atmosfera_mood,
    materiales_visibles = excluded.materiales_visibles,
    elementos_arquitectonicos = excluded.elementos_arquitectonicos;

  update public.project_photo_analysis_jobs set status = 'succeeded', result = p_result,
    progress = jsonb_set(jsonb_set(progress, '{phase}', '"done"'), '{processed}', to_jsonb(jsonb_array_length(files))),
    error_code = null, error = null, batch_state = '{}'::jsonb,
    lease_token = null, lease_until = null, completed_at = clock_timestamp(), updated_at = clock_timestamp()
    where id = p_job;
  return true;
end;
$$;

revoke all on function public.project_photo_analysis_summary(uuid),
  public.project_photo_analysis_text_array(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.project_photo_analysis_start(uuid, bigint, jsonb, text, integer, integer),
  public.project_photo_analysis_claim(),
  public.project_photo_analysis_checkpoint(uuid, uuid, jsonb, jsonb),
  public.project_photo_analysis_fail(uuid, uuid, text, text, boolean, jsonb, integer),
  public.project_photo_analysis_complete(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.project_photo_analysis_start(uuid, bigint, jsonb, text, integer, integer),
  public.project_photo_analysis_claim(),
  public.project_photo_analysis_checkpoint(uuid, uuid, jsonb, jsonb),
  public.project_photo_analysis_fail(uuid, uuid, text, text, boolean, jsonb, integer),
  public.project_photo_analysis_complete(uuid, uuid, jsonb) to service_role;

commit;
