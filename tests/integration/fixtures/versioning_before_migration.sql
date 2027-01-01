-- Simulate a populated migration-003 database. Equal names are distinct artifacts.
insert into public.knowledge_documents (
  id, organization_id, source_name, source_hash, status, expected_chunk_count,
  persisted_chunk_count, completed_at
) values
  ('ae330000-0000-4000-8000-000000000001', 'org-momentum-co', 'Legacy SOP.pdf', 'upgrade-complete-a', 'complete', 2, 2, now()),
  ('ae330000-0000-4000-8000-000000000002', 'org-momentum-co', 'Legacy SOP.pdf', 'upgrade-complete-b', 'complete', 1, 1, now()),
  ('ae330000-0000-4000-8000-000000000003', 'org-momentum-co', 'Legacy Retry.pdf', 'upgrade-failed', 'failed', 2, 1, null),
  ('ae330000-0000-4000-8000-000000000004', 'org-momentum-co', 'Legacy Pending.pdf', 'upgrade-processing', 'processing', 2, 1, null);

insert into public.knowledge_chunks (id, organization_id, document_id, chunk_index, title, chunk_text, embedding)
select 83000 + sample.i, 'org-momentum-co', sample.version_id, sample.position, sample.title, sample.body,
       (array[0, 0, 1] || array_fill(0, array[1533]))::vector
from (values
  (1, 'ae330000-0000-4000-8000-000000000001'::uuid, 0, 'Legacy SOP.pdf - Part 1', 'Legacy alpha'),
  (2, 'ae330000-0000-4000-8000-000000000001'::uuid, 1, 'Legacy SOP.pdf - Part 2', ' beta'),
  (3, 'ae330000-0000-4000-8000-000000000002'::uuid, 0, 'Legacy SOP.pdf - Part 1', 'Distinct equal-title artifact'),
  (4, 'ae330000-0000-4000-8000-000000000003'::uuid, 0, 'Legacy Retry.pdf - Part 1', repeat('r', 1000)),
  (5, 'ae330000-0000-4000-8000-000000000004'::uuid, 0, 'Legacy Pending.pdf - Part 1', repeat('p', 1000))
) as sample(i, version_id, position, title, body);
