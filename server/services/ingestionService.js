const { createEmbedding } = require("./embeddingService");

async function rpc(supabase, name, params, single = false) {
  const query = supabase.rpc(name, params);
  const { data, error } = await (single ? query.single() : query);
  if (error) throw error;
  return data;
}

// PostgreSQL substr and Array.from both operate on Unicode code points.
function splitContent(content) {
  const characters = Array.from(content);
  const chunks = [];
  for (let offset = 0; offset < characters.length; offset += 1000) {
    chunks.push(characters.slice(offset, offset + 1000).join(""));
  }
  return chunks;
}

function resultFor(ingestion, chunksProcessed, reused) {
  return {
    // Preserve the upload response's existing artifact UUID.
    documentId: ingestion.document_id,
    versionId: ingestion.document_id,
    logicalDocumentId: ingestion.logical_document_id,
    status: ingestion.status,
    expectedChunkCount: ingestion.expected_chunk_count,
    persistedChunkCount: ingestion.persisted_chunk_count,
    chunksProcessed,
    reused
  };
}

async function indexSnapshot(supabase, content, ingestion, failAfterChunk) {
  if (ingestion.status === "complete") return resultFor(ingestion, 0, true);

  const attempt = {
    target_version_id: ingestion.document_id,
    target_attempt_id: ingestion.attempt_id
  };

  try {
    const chunks = splitContent(content);
    if (chunks.length !== ingestion.expected_chunk_count) {
      throw new Error("Knowledge chunk recipe does not match the snapshot");
    }

    const positions = await rpc(supabase, "knowledge_ingestion_positions", attempt);
    const persisted = new Set(positions.map((row) => row.chunk_index));
    let chunksProcessed = 0;

    for (const [index, chunk] of chunks.entries()) {
      if (persisted.has(index)) continue;
      const inserted = await rpc(supabase, "write_knowledge_chunk", {
        ...attempt,
        target_chunk_index: index,
        target_embedding: await createEmbedding(chunk)
      });
      if (inserted) chunksProcessed++;
      if (chunksProcessed === failAfterChunk) {
        const error = new Error("Controlled ingestion failure");
        error.code = "TEST_INGESTION_FAILURE";
        throw error;
      }
    }

    const completed = await rpc(supabase, "complete_knowledge_ingestion", attempt, true);
    return resultFor(completed, chunksProcessed, false);
  } catch (error) {
    try {
      await rpc(supabase, "fail_knowledge_ingestion", {
        ...attempt,
        target_error_code: error.code === "TEST_INGESTION_FAILURE"
          ? error.code : "INGESTION_FAILED"
      });
    } catch (failureStateError) {
      error.failureStateError = failureStateError;
    }
    throw error;
  }
}

async function ingestDocument(supabase, {
  organizationId, sourceName, sourceHash, content, failAfterChunk = null
}) {
  if (!organizationId || !sourceName || !sourceHash || typeof content !== "string" || !content.trim()) {
    throw new Error("A valid document ingestion request is required");
  }
  const ingestion = await rpc(supabase, "begin_knowledge_ingestion", {
    target_organization_id: organizationId,
    target_source_name: sourceName,
    target_source_hash: sourceHash,
    target_content: content
  }, true);
  return indexSnapshot(supabase, content, ingestion, failAfterChunk);
}

// Internal indexing primitive for existing, assigned revisions. No authoring route.
async function indexRevision(supabase, { versionId, content, failAfterChunk = null }) {
  const ingestion = await rpc(supabase, "begin_knowledge_revision_indexing", {
    target_version_id: versionId,
    target_content: content
  }, true);
  return indexSnapshot(supabase, content, ingestion, failAfterChunk);
}

module.exports = { ingestDocument, indexRevision };
