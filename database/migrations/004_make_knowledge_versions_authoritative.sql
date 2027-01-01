-- Keep migration 003 artifact IDs as version IDs, including in knowledge_chunks.document_id.
begin;

create table public.knowledge_logical_documents (
  id uuid primary key default gen_random_uuid(),
  organization_id text not null references public.organizations(id) on delete cascade,
  title text not null check (btrim(title) <> ''),
  current_version_id uuid,
  current_version_status text generated always as ('complete'::text) stored,
  unique (id, organization_id)
);

alter table public.knowledge_documents
  add column logical_document_id uuid,
  add column base_version_id uuid,
  add column canonical_content text,
  add column content_format text check (content_format in ('text', 'markdown')),
  add column content_hash text,
  add column provenance text,
  add column attempt_id uuid,
  alter column source_hash drop not null;

-- One logical document per existing artifact. Never group by a title or parsed revision.
update public.knowledge_documents version
set logical_document_id = gen_random_uuid(),
    provenance = case when status = 'complete' then 'legacy_reconstructed' else 'legacy_pending' end,
    content_format = case when status = 'complete' then 'text' end,
    canonical_content = case when status = 'complete' then coalesce((
      select string_agg(coalesce(chunk.chunk_text, ''), '' order by chunk.chunk_index)
      from public.knowledge_chunks chunk where chunk.document_id = version.id
    ), '') end;

update public.knowledge_documents
set content_hash = encode(sha256(convert_to(canonical_content, 'UTF8')), 'hex');

insert into public.knowledge_logical_documents (id, organization_id, title, current_version_id)
select logical_document_id, organization_id, source_name, case when status = 'complete' then id end
from public.knowledge_documents;

alter table public.knowledge_documents
  alter column logical_document_id set not null,
  alter column provenance set not null,
  add constraint knowledge_versions_provenance_check check (
    (provenance = 'legacy_pending' and source_hash is not null
      and base_version_id is null and canonical_content is null
      and content_format is null and status <> 'complete')
    or (provenance in ('legacy_reconstructed', 'pdf_import') and source_hash is not null
      and base_version_id is null and canonical_content is not null
      and content_format is not distinct from 'text')
    or (provenance = 'revision' and source_hash is null and base_version_id is not null
      and canonical_content is not null and content_format is not null)
  ),
  add constraint knowledge_version_parent_fk foreign key (logical_document_id, organization_id)
    references public.knowledge_logical_documents (id, organization_id) on delete cascade,
  add constraint knowledge_version_parent_id_key unique (logical_document_id, id),
  add constraint knowledge_version_current_key unique (logical_document_id, id, status),
  add constraint knowledge_version_org_key unique (id, organization_id),
  add constraint knowledge_version_base_fk foreign key (logical_document_id, base_version_id)
    references public.knowledge_documents (logical_document_id, id) deferrable initially deferred,
  add constraint knowledge_version_distinct_base check (base_version_id <> id);

alter table public.knowledge_logical_documents
  add constraint knowledge_current_version_fk
    foreign key (id, current_version_id, current_version_status)
    references public.knowledge_documents (logical_document_id, id, status)
    deferrable initially deferred;

alter table public.knowledge_chunks
  add constraint knowledge_chunk_version_org_fk foreign key (document_id, organization_id)
    references public.knowledge_documents (id, organization_id) on delete cascade;

create index knowledge_logical_documents_org_idx
  on public.knowledge_logical_documents (organization_id);

-- Only migrated incomplete PDFs may acquire their first snapshot on retry.
create function public.guard_knowledge_version_snapshot()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.content_hash := encode(sha256(convert_to(new.canonical_content, 'UTF8')), 'hex');
  if tg_op = 'INSERT' then return new; end if;
  if (new.id, new.logical_document_id, new.organization_id, new.base_version_id,
      new.source_name, new.source_hash, new.created_at)
      is distinct from
     (old.id, old.logical_document_id, old.organization_id, old.base_version_id,
      old.source_name, old.source_hash, old.created_at)
    or (
      (new.provenance, new.content_format, new.canonical_content, new.expected_chunk_count)
        is distinct from
      (old.provenance, old.content_format, old.canonical_content, old.expected_chunk_count)
      and not (old.provenance = 'legacy_pending' and new.provenance = 'pdf_import')
    )
    or (old.status = 'complete' and new.status <> old.status)
  then
    raise exception 'Knowledge version snapshot is immutable';
  end if;
  return new;
end
$$;

create trigger knowledge_version_snapshot_immutable
before insert or update on public.knowledge_documents
for each row execute function public.guard_knowledge_version_snapshot();

alter table public.knowledge_logical_documents enable row level security;
revoke all on public.knowledge_logical_documents, public.knowledge_documents, public.knowledge_chunks
  from public, anon, authenticated;
grant select on public.knowledge_logical_documents, public.knowledge_documents, public.knowledge_chunks
  to authenticated;
grant select, insert, update, delete on public.knowledge_logical_documents to service_role;

create policy "Members can see current logical documents"
on public.knowledge_logical_documents for select to authenticated using (
  current_version_id is not null and exists (
    select 1 from public.organization_memberships membership
    where membership.organization_id = knowledge_logical_documents.organization_id
      and membership.user_id = (select auth.uid())
  )
);

drop policy "Organization members can view knowledge documents" on public.knowledge_documents;
create policy "Members can read only current complete versions"
on public.knowledge_documents for select to authenticated using (
  status = 'complete' and exists (
    select 1 from public.knowledge_logical_documents document
    where document.id = knowledge_documents.logical_document_id
      and document.organization_id = knowledge_documents.organization_id
      and document.current_version_id = knowledge_documents.id
  )
);

drop policy "Organization members can view knowledge chunks" on public.knowledge_chunks;
drop policy "Organization members can create knowledge chunks" on public.knowledge_chunks;
create policy "Members can read chunks of current versions"
on public.knowledge_chunks for select to authenticated using (
  exists (
    select 1 from public.knowledge_documents version
    where version.id = knowledge_chunks.document_id
      and version.organization_id = knowledge_chunks.organization_id
  )
);

drop function public.begin_knowledge_ingestion(text, text, text, integer);
drop function public.fail_knowledge_ingestion(uuid, text);
drop function public.complete_knowledge_ingestion(uuid);
drop function public.match_chunks(vector, double precision, integer, text);

-- Every processing RPC takes the version lock and rechecks caller, scope and attempt.
-- Keep the shared guard outside the exposed API schema.
create schema if not exists knowledge_internal;
revoke all on schema knowledge_internal from public, anon, authenticated;

create function knowledge_internal.lock_attempt(target_version_id uuid, target_attempt_id uuid)
returns public.knowledge_documents
language plpgsql set search_path = '' as $$
declare version public.knowledge_documents;
begin
  select v.* into version
  from public.knowledge_documents v
  where v.id = target_version_id and v.attempt_id = target_attempt_id
    and v.status = 'processing' and v.processing_user_id = (select auth.uid())
    and exists (
      select 1 from public.organization_memberships m
      where m.organization_id = v.organization_id and m.user_id = (select auth.uid())
    )
  for update;
  if not found then
    raise exception 'Knowledge ingestion attempt is unavailable' using errcode = '42501';
  end if;
  return version;
end
$$;

-- PDF idempotency remains organization + artifact hash. Only this RPC creates imports.
create function public.begin_knowledge_ingestion(
  target_organization_id text, target_source_name text, target_source_hash text,
  target_content text
)
returns table (document_id uuid, logical_document_id uuid, status text, attempt_id uuid,
               expected_chunk_count integer, persisted_chunk_count integer)
language plpgsql security definer set search_path = '' as $$
declare
  version public.knowledge_documents;
  parent_id uuid;
  chunk_count integer := (char_length(target_content) + 999) / 1000;
begin
  if (select auth.uid()) is null or not exists (
    select 1 from public.organization_memberships m
    where m.organization_id = target_organization_id and m.user_id = (select auth.uid())
  ) then
    raise exception 'Knowledge organization is unavailable' using errcode = '42501';
  end if;
  if nullif(btrim(target_source_name), '') is null or nullif(btrim(target_source_hash), '') is null
    or nullif(btrim(target_content), '') is null
    or coalesce(chunk_count, 0) < 1
  then
    raise exception 'Source name, hash and content are required';
  end if;

  -- Serialize the lookup and initial creation for this artifact, without a second parent.
  perform pg_advisory_xact_lock(hashtext(target_organization_id), hashtext(target_source_hash));
  select v.* into version from public.knowledge_documents v
  where v.organization_id = target_organization_id and v.source_hash = target_source_hash
  for update;

  if not found then
    insert into public.knowledge_logical_documents (organization_id, title)
    values (target_organization_id, target_source_name) returning id into parent_id;

    insert into public.knowledge_documents (
      organization_id, logical_document_id, source_name, source_hash, provenance,
      content_format, canonical_content, expected_chunk_count, attempt_id
    ) values (
      target_organization_id, parent_id, target_source_name, target_source_hash, 'pdf_import',
      'text', target_content, chunk_count, gen_random_uuid()
    ) returning * into version;
  elsif version.status <> 'complete' then
    if version.provenance = 'legacy_pending' then
      -- Keep matching old positions. An old UTF-16 boundary can differ from the new
      -- canonical character boundary; rebuild only mismatching incomplete positions.
      delete from public.knowledge_chunks c where c.document_id = version.id and (
        c.chunk_index >= chunk_count or c.embedding is null or
        c.chunk_text is distinct from substr(target_content, c.chunk_index * 1000 + 1, 1000)
      );
      update public.knowledge_documents v
      set canonical_content = target_content, content_format = 'text',
          provenance = 'pdf_import', expected_chunk_count = chunk_count
      where v.id = version.id returning * into version;
    elsif version.canonical_content is distinct from target_content then
      raise exception 'Retry content does not match the stored snapshot';
    end if;

    update public.knowledge_documents v
    set status = 'processing', processing_user_id = (select auth.uid()),
        attempt_id = gen_random_uuid(), error_code = null, updated_at = now()
    where v.id = version.id returning * into version;
  elsif version.provenance = 'pdf_import' and version.canonical_content is distinct from target_content then
    raise exception 'Retry content does not match the stored snapshot';
  end if;

  return query select version.id, version.logical_document_id, version.status, version.attempt_id,
    version.expected_chunk_count, version.persisted_chunk_count;
end
$$;

-- There is no authenticated revision-creation or activation operation in Slice 3.
-- A pre-existing revision can only be processed by its assigned organization member.
create function public.begin_knowledge_revision_indexing(target_version_id uuid, target_content text)
returns table (document_id uuid, logical_document_id uuid, status text, attempt_id uuid,
               expected_chunk_count integer, persisted_chunk_count integer)
language plpgsql security definer set search_path = '' as $$
declare version public.knowledge_documents;
begin
  select v.* into version from public.knowledge_documents v
  where v.id = target_version_id and v.provenance = 'revision'
    and v.processing_user_id = (select auth.uid())
    and exists (
      select 1 from public.organization_memberships m
      where m.organization_id = v.organization_id and m.user_id = (select auth.uid())
    )
  for update;
  if not found then
    raise exception 'Knowledge revision is unavailable' using errcode = '42501';
  end if;
  if version.canonical_content is distinct from target_content then
    raise exception 'Retry content does not match the stored snapshot';
  end if;
  if version.status <> 'complete' then
    update public.knowledge_documents v set status = 'processing',
      attempt_id = gen_random_uuid(), error_code = null, updated_at = now()
    where v.id = version.id returning * into version;
  end if;
  return query select version.id, version.logical_document_id, version.status, version.attempt_id,
    version.expected_chunk_count, version.persisted_chunk_count;
end
$$;

create function public.knowledge_ingestion_positions(target_version_id uuid, target_attempt_id uuid)
returns table (chunk_index integer)
language plpgsql security definer set search_path = '' as $$
begin
  perform knowledge_internal.lock_attempt(target_version_id, target_attempt_id);
  return query select c.chunk_index from public.knowledge_chunks c where c.document_id = target_version_id;
end
$$;

create function public.write_knowledge_chunk(
  target_version_id uuid, target_attempt_id uuid, target_chunk_index integer,
  target_embedding vector
)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare version public.knowledge_documents;
begin
  version := knowledge_internal.lock_attempt(target_version_id, target_attempt_id);
  if target_chunk_index is null or target_chunk_index < 0
    or target_chunk_index >= version.expected_chunk_count or target_embedding is null
  then
    raise exception 'Invalid knowledge chunk';
  end if;

  insert into public.knowledge_chunks (document_id, organization_id, chunk_index, title, chunk_text, embedding)
  values (
    version.id, version.organization_id, target_chunk_index,
    version.source_name || ' - Part ' || (target_chunk_index + 1),
    substr(version.canonical_content, target_chunk_index * 1000 + 1, 1000),
    target_embedding
  )
  on conflict (document_id, chunk_index) do nothing;
  return found;
end
$$;

create function public.fail_knowledge_ingestion(
  target_version_id uuid, target_attempt_id uuid, target_error_code text
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform knowledge_internal.lock_attempt(target_version_id, target_attempt_id);
  update public.knowledge_documents v
  set status = 'failed', attempt_id = null, updated_at = now(),
      error_code = coalesce(nullif(left(target_error_code, 64), ''), 'INGESTION_FAILED'),
      persisted_chunk_count = (
        select count(*)::integer from public.knowledge_chunks c where c.document_id = v.id
      )
  where v.id = target_version_id;
end
$$;

create function public.complete_knowledge_ingestion(target_version_id uuid, target_attempt_id uuid)
returns table (document_id uuid, logical_document_id uuid, status text, attempt_id uuid,
               expected_chunk_count integer, persisted_chunk_count integer)
language plpgsql security definer set search_path = '' as $$
declare
  version public.knowledge_documents;
  actual_count integer;
begin
  version := knowledge_internal.lock_attempt(target_version_id, target_attempt_id);
  select count(*)::integer into actual_count from public.knowledge_chunks c
  where c.document_id = version.id and c.chunk_index < version.expected_chunk_count
    and c.embedding is not null
    and c.chunk_text = substr(version.canonical_content, c.chunk_index * 1000 + 1, 1000);

  if actual_count <> version.expected_chunk_count or exists (
    select 1 from public.knowledge_chunks c
    where c.document_id = version.id and c.chunk_index >= version.expected_chunk_count
  ) then
    raise exception 'Knowledge version chunk set is incomplete';
  end if;

  update public.knowledge_documents v set status = 'complete', attempt_id = null,
    processing_user_id = case when v.provenance = 'pdf_import' then null else v.processing_user_id end,
    persisted_chunk_count = actual_count, completed_at = now(), updated_at = now(), error_code = null
  where v.id = version.id returning * into version;

  -- Compatibility: completing a standalone first PDF import makes only that import available.
  -- Revision completion cannot activate a successor, including when the pointer is null.
  if version.provenance = 'pdf_import' then
    update public.knowledge_logical_documents
    set current_version_id = version.id
    where id = version.logical_document_id and current_version_id is null;
  end if;

  return query select version.id, version.logical_document_id, version.status, version.attempt_id,
    version.expected_chunk_count, version.persisted_chunk_count;
end
$$;

create function public.match_chunks(
  query_embedding vector, match_threshold double precision, match_count integer,
  target_organization_id text
)
returns table (
  id bigint, title text, chunk_text text, similarity double precision,
  document_id uuid, version_id uuid, document_title text
)
language sql stable security invoker set search_path = public, extensions as $$
  select c.id, c.title, c.chunk_text, 1 - (c.embedding <=> query_embedding),
         v.logical_document_id, v.id, v.source_name
  from public.knowledge_chunks c
  join public.knowledge_documents v on v.id = c.document_id and v.organization_id = c.organization_id
  where c.organization_id = target_organization_id and c.embedding is not null
    and 1 - (c.embedding <=> query_embedding) > match_threshold
  order by c.embedding <=> query_embedding, c.id
  limit match_count;
$$;

revoke all on function
  public.guard_knowledge_version_snapshot(),
  knowledge_internal.lock_attempt(uuid, uuid),
  public.begin_knowledge_ingestion(text, text, text, text),
  public.begin_knowledge_revision_indexing(uuid, text),
  public.knowledge_ingestion_positions(uuid, uuid),
  public.write_knowledge_chunk(uuid, uuid, integer, vector),
  public.fail_knowledge_ingestion(uuid, uuid, text),
  public.complete_knowledge_ingestion(uuid, uuid),
  public.match_chunks(vector, double precision, integer, text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.begin_knowledge_ingestion(text, text, text, text),
  public.begin_knowledge_revision_indexing(uuid, text),
  public.knowledge_ingestion_positions(uuid, uuid),
  public.write_knowledge_chunk(uuid, uuid, integer, vector),
  public.fail_knowledge_ingestion(uuid, uuid, text),
  public.complete_knowledge_ingestion(uuid, uuid),
  public.match_chunks(vector, double precision, integer, text)
  to authenticated;

commit;
