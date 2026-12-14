-- Photo storage 'none' and AI project title suggestion (multimedia pipeline, specs S15/S16, T12).
-- Builds on 20261214170429_project_photo_analysis.sql and 20261214174739_project_photo_storage.sql
-- (both already applied; never edited):
--   * projects.photo_storage also accepts 'none': a project created "from scratch" that only
--     manages publication images (S15). No backfill. The column INSERT grant already exists
--     (20261214174739). Add mode keeps requiring 'storage' ('none' -> invalid_project).
--   * project_photo_analysis_jobs.suggest_title (default false): create-mode jobs started with
--     suggestTitle also ask the editorial step for a project title, returned as result.titulo
--     (S16: loose images have no folder name). The flag is stored in the job so retries,
--     leases and resume keep it. It is not browser-readable (no column grant).
-- Functions are replaced as in the previous migration (search_path = '', service_role-only
-- grants, lock order project -> job). start() gets a trailing p_suggest_title default false:
-- the 7-argument overload is dropped so PostgREST resolves a single function, and callers that
-- omit the parameter keep working.
begin;

-- ------------------------------------------------------------------ projects

alter table public.projects drop constraint if exists projects_photo_storage_check;
alter table public.projects
  add constraint projects_photo_storage_check check (photo_storage in ('nas', 'storage', 'none'));

-- ------------------------------------------------------------------ jobs

alter table public.project_photo_analysis_jobs
  add column if not exists suggest_title boolean not null default false;

-- Enqueue. Same rules as before plus p_suggest_title:
--   * 'add' with p_suggest_title = true -> invalid_request (a title is a create-mode output).
--   * An active job is reused only when files, mode AND suggest_title all match; an active job
--     of the same project that differs in any of them is a `conflict` (unless stale, as before).
--   * Resume of a failed job requires the same files, batch size and mode. When suggest_title
--     differs the photo batches and tags are still carried, but the editorial output
--     (descripcion, heroica, titulo) is dropped so that step runs again with the right prompt.
drop function if exists public.project_photo_analysis_start(uuid, bigint, jsonb, text, integer, integer, text);
create function public.project_photo_analysis_start(
  p_actor uuid, p_project bigint, p_files jsonb, p_model text, p_batch_size integer,
  p_daily_limit integer default 10, p_mode text default 'create', p_suggest_title boolean default false
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_storage text;
  v_admin boolean;
  v_job public.project_photo_analysis_jobs%rowtype;
  v_batch integer := coalesce(p_batch_size, 8);
  v_limit integer := coalesce(p_daily_limit, 10);
  v_mode text := coalesce(p_mode, 'create');
  v_suggest boolean := coalesce(p_suggest_title, false);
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
    or v_mode not in ('create', 'add') or (v_mode = 'add' and v_suggest) then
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
    if v_job.files = p_files and v_job.mode = v_mode and v_job.suggest_title = v_suggest then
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

  select case when j.suggest_title = v_suggest
      then j.batch_state - 'diagnostic' - 'descriptionAttempts' - 'descriptionFeedback'
      else j.batch_state - 'diagnostic' - 'descriptionAttempts' - 'descriptionFeedback'
        - 'descripcion' - 'heroica' - 'titulo' end into v_carry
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
    progress, mode, suggest_title
  ) values (
    p_project, v_owner, p_actor, p_model, v_base, p_files, v_batch,
    coalesce(v_carry, '{}'::jsonb),
    jsonb_build_object('phase', 'queued', 'total', v_total, 'processed', least(v_total, v_done * v_batch),
      'batchesTotal', ((v_total + v_batch - 1) / v_batch), 'batchesDone', v_done),
    v_mode, v_suggest
  ) returning * into v_job;
  return public.project_photo_analysis_summary(v_job.id)
    || jsonb_build_object('reused', false, 'resumedBatches', v_done);
end;
$$;

-- Claim: identical to before, plus suggestTitle for the worker (create-mode title suggestion).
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
      'state', v_job.batch_state, 'progress', v_job.progress, 'mode', v_job.mode,
      'suggestTitle', v_job.suggest_title);
  end loop;
  return null;
end;
$$;

-- Final write (T12: optional create-mode `titulo`). Create mode: every previous validation (exactly one heroica, description,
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
  -- The title is optional and only exists for jobs started with suggest_title: when present
  -- it must be a string of 1..80 characters with no leading/trailing blanks.
  if p_result is not null and jsonb_typeof(p_result) = 'object' and p_result ? 'titulo'
    and (not v_job.suggest_title
      or jsonb_typeof(p_result->'titulo') <> 'string'
      or p_result->>'titulo' <> btrim(p_result->>'titulo')
      or char_length(p_result->>'titulo') not between 1 and 80) then
    raise exception 'invalid_response';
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


-- Grants: dropping start() removed its grants; recreate as before (the replaced functions keep
-- theirs, restated for clarity). Nothing is granted on suggest_title to the browser roles.
revoke all on function public.project_photo_analysis_start(uuid, bigint, jsonb, text, integer, integer, text, boolean),
  public.project_photo_analysis_claim(),
  public.project_photo_analysis_complete(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.project_photo_analysis_start(uuid, bigint, jsonb, text, integer, integer, text, boolean),
  public.project_photo_analysis_claim(),
  public.project_photo_analysis_complete(uuid, uuid, jsonb) to service_role;

commit;
