-- Storage-backed projects and "add photos" analysis (multimedia pipeline, specs S13/S14).
-- Builds on 20261214170429_project_photo_analysis.sql (already applied; never edited):
--   * projects.photo_storage marks where a project's photos live ('nas' | 'storage'),
--     so a Storage project is edited/deleted against Supabase only (S13).
--   * project_photo_analysis_jobs.mode: 'create' (default, unchanged behaviour) or
--     'add' (S14): analyses only the newly uploaded photos of an existing Storage
--     project. Add mode runs the per-photo batch step only (no tags, no editorial
--     description, no heroica) and `complete` upserts just those rows.
-- Functions are replaced with create or replace (search_path = '', grants, lock order
-- project -> job and the T9 hardening kept). The 6-argument start() is dropped and
-- recreated with a trailing p_mode default, so callers that omit it keep working.
begin;

-- ------------------------------------------------------------------ projects

alter table public.projects
  add column if not exists photo_storage text
  constraint projects_photo_storage_check check (photo_storage in ('nas', 'storage'));

-- 20261109000200_project_authority_guard revoked table-level INSERT on projects and
-- granted it per column (snapshot of the columns that existed then). A new column
-- needs its own grant, or the multimedia draft insert fails with 42501.
grant insert (photo_storage) on public.projects to authenticated;

-- Projects that already hold Storage-backed photos (created by the multimedia flow).
-- Everything else stays null (legacy NAS behaviour). RLS on projects is untouched; the
-- client writes the column in the draft insert.
update public.projects p set photo_storage = 'storage'
  where p.photo_storage is null
    and exists (select 1 from public.project_photos ph
      where ph.project_id = p.id and ph.storage_base_path is not null);

-- ------------------------------------------------------------------ jobs

alter table public.project_photo_analysis_jobs
  add column if not exists mode text not null default 'create'
  constraint project_photo_analysis_jobs_mode_check check (mode in ('create', 'add'));

-- Browser-readable like the other polling columns (grants are per column).
grant select (mode) on public.project_photo_analysis_jobs to authenticated;

-- Internal helper (same shape as before + mode).
create or replace function public.project_photo_analysis_summary(p_job uuid)
returns jsonb language sql volatile security definer set search_path = '' as $$
  select jsonb_build_object(
    'jobId', j.id, 'projectId', j.project_id::text, 'status', j.status,
    'total', jsonb_array_length(j.files), 'updatedAt', j.updated_at, 'mode', j.mode
  ) from public.project_photo_analysis_jobs j where j.id = p_job;
$$;

-- Enqueue. Same rules as before (owner/admin, validation, one active job with stale
-- replacement, daily quota, resume of a failed job) plus p_mode:
--   * 'create' (default): unchanged.
--   * 'add': the project must have photo_storage = 'storage' (`invalid_project`), and
--     the distinct photos of the project after adding (existing Storage rows + new
--     stems) must be <= 100 (`too_many_photos`). Reuse and resume match
--     (project, files, mode); a job of the other mode for the same project is a
--     `conflict` while active.
drop function if exists public.project_photo_analysis_start(uuid, bigint, jsonb, text, integer, integer);
create function public.project_photo_analysis_start(
  p_actor uuid, p_project bigint, p_files jsonb, p_model text, p_batch_size integer,
  p_daily_limit integer default 10, p_mode text default 'create'
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_storage text;
  v_admin boolean;
  v_job public.project_photo_analysis_jobs%rowtype;
  v_batch integer := coalesce(p_batch_size, 8);
  v_limit integer := coalesce(p_daily_limit, 10);
  v_mode text := coalesce(p_mode, 'create');
  v_count integer;
  v_carry jsonb;
  v_done integer := 0;
  v_total integer;
  v_base text;
begin
  if p_actor is null or p_project is null or p_project <= 0 or p_files is null
    or jsonb_typeof(p_files) <> 'array' or jsonb_array_length(p_files) not between 1 and 100
    or p_model is null or p_model !~ '^claude-[a-zA-Z0-9._:-]{1,113}$'
    or v_batch not between 1 and 12 or v_limit not between 1 and 10000
    or v_mode not in ('create', 'add') then
    raise exception 'invalid_request';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_files) f
    where jsonb_typeof(f) <> 'string' or (f #>> '{}') !~ '^[A-Za-z0-9_-]{1,120}$'
  ) or (select count(distinct f #>> '{}') from jsonb_array_elements(p_files) f) <> jsonb_array_length(p_files) then
    raise exception 'invalid_request';
  end if;
  v_total := jsonb_array_length(p_files);

  select p."user", p.photo_storage into v_owner, v_storage
    from public.projects p where p.id = p_project for update;
  if not found then raise exception 'forbidden'; end if;
  v_admin := exists (select 1 from public."userData" u where u.uid = p_actor and u.role = 'admin');
  if v_owner is distinct from p_actor and not v_admin then raise exception 'forbidden'; end if;
  if v_owner is null then raise exception 'invalid_project'; end if;
  if v_mode = 'add' and v_storage is distinct from 'storage' then raise exception 'invalid_project'; end if;
  v_base := v_owner::text || '/proyectos/' || p_project::text;

  select * into v_job from public.project_photo_analysis_jobs
    where project_id = p_project and status in ('queued', 'running') for update;
  if found then
    if v_job.files = p_files and v_job.mode = v_mode then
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

  if v_mode = 'add' then
    -- Distinct (folder, file) pairs of the project once the new stems exist: a stem that
    -- already has a row is counted once (it is refreshed, never duplicated).
    select count(*) into v_count from (
      select ph.storage_base_path, ph.filename from public.project_photos ph
        where ph.project_id = p_project and ph.storage_base_path is not null
      union
      select v_base, (s #>> '{}') || '.jpg' from jsonb_array_elements(p_files) s
    ) t;
    if v_count > 100 then raise exception 'too_many_photos'; end if;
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
      and j.mode = v_mode
      and j.error_code is distinct from 'project_changed'
      and j.completed_at > clock_timestamp() - interval '24 hours'
      and jsonb_typeof(j.batch_state -> 'photos') = 'array'
      and jsonb_typeof(j.batch_state -> 'nextBatch') = 'number'
    order by j.completed_at desc limit 1;
  if v_carry is not null then
    v_done := least(((v_total + v_batch - 1) / v_batch), (v_carry ->> 'nextBatch')::integer);
  end if;

  insert into public.project_photo_analysis_jobs(
    project_id, owner_id, requested_by, requested_model, storage_base_path, files, batch_size, batch_state,
    progress, mode
  ) values (
    p_project, v_owner, p_actor, p_model, v_base, p_files, v_batch,
    coalesce(v_carry, '{}'::jsonb),
    jsonb_build_object('phase', 'queued', 'total', v_total, 'processed', least(v_total, v_done * v_batch),
      'batchesTotal', ((v_total + v_batch - 1) / v_batch), 'batchesDone', v_done),
    v_mode
  ) returning * into v_job;
  return public.project_photo_analysis_summary(v_job.id)
    || jsonb_build_object('reused', false, 'resumedBatches', v_done);
end;
$$;

-- Claim: identical to before, plus the job mode for the worker.
create or replace function public.project_photo_analysis_claim()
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
      'state', v_job.batch_state, 'progress', v_job.progress, 'mode', v_job.mode);
  end loop;
  return null;
end;
$$;

-- Final write. Create mode: every previous validation (exactly one heroica, description,
-- tags, one entry per file). Add mode: result = { mode: 'add', foto_tags }, one entry per
-- added file, ratings only 'principal' | 'apoyo' (never 'heroica'); only those rows are
-- upserted (rating 7 / null, never 10) and an existing heroica row keeps its rating if a
-- stem is re-analysed. The project row itself is never written.
create or replace function public.project_photo_analysis_complete(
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
  if v_job.mode = 'add' then
    if p_result is null or jsonb_typeof(p_result) <> 'object'
      or p_result->>'mode' is distinct from 'add'
      or jsonb_typeof(p_result->'foto_tags') is distinct from 'array'
      or jsonb_array_length(p_result->'foto_tags') <> jsonb_array_length(v_job.files)
      or exists (select 1 from jsonb_array_elements(p_result->'foto_tags') f
        where coalesce(f->>'rating', '') not in ('principal', 'apoyo')
          or coalesce(f->>'filename', '') = '' or coalesce(f->>'supabase_url', '') = ''
          or coalesce(btrim(f->>'descripcion_corta'), '') = '')
      or (select count(distinct f->>'filename') from jsonb_array_elements(p_result->'foto_tags') f)
        <> jsonb_array_length(v_job.files)
      or exists (select 1 from jsonb_array_elements(p_result->'foto_tags') f
        where not (f->>'filename') in (select (s #>> '{}') || '.jpg' from jsonb_array_elements(v_job.files) s))
    then raise exception 'invalid_response'; end if;
  elsif p_result is null or jsonb_typeof(p_result) <> 'object'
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

  insert into public.project_photos as pp(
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
  do update set description = excluded.description,
    -- Add mode never demotes an existing heroica; create mode replaces as before.
    rating = case when v_job.mode = 'add' and pp.rating = 10 then pp.rating else excluded.rating end,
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

-- Grants: dropping start() removed its grants; recreate exactly as the original (the
-- replaced functions keep theirs, restated for clarity).
revoke all on function public.project_photo_analysis_summary(uuid) from public, anon, authenticated, service_role;
revoke all on function public.project_photo_analysis_start(uuid, bigint, jsonb, text, integer, integer, text),
  public.project_photo_analysis_claim(),
  public.project_photo_analysis_complete(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.project_photo_analysis_start(uuid, bigint, jsonb, text, integer, integer, text),
  public.project_photo_analysis_claim(),
  public.project_photo_analysis_complete(uuid, uuid, jsonb) to service_role;

commit;
