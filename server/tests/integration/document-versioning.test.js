const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { after, before, test } = require("node:test");

process.env.OPENAI_API_KEY ||= "local-integration-test-key";
require("./support/mock-openai");

const { ingestDocument, indexRevision } = require("../../services/ingestionService");
const { createAuthorizationFixture, createEmbedding, startApplication } =
  require("./support/authorization-fixture");

let fixture;
let app;
const legacy = [1, 2, 3, 4].map((n) => `ae330000-0000-4000-8000-00000000000${n}`);

before(async () => {
  fixture = await createAuthorizationFixture({ prefix: "VERSION", includeNoMembership: false });
  app = await startApplication({ mockOpenAI: true });
});

after(async () => {
  await app?.stop();
  await fixture?.cleanup();
});

async function data(query) {
  const result = await query;
  assert.equal(result.error, null, result.error?.message);
  return result.data;
}

async function request(path, user = fixture.users.a, body) {
  const response = await fetch(app.baseUrl + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${user.accessToken}`,
      ...(body && { "Content-Type": "application/json" })
    },
    body: body && JSON.stringify(body)
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result;
}

async function version(id) {
  return data(fixture.admin.from("knowledge_documents").select("*").eq("id", id).single());
}

async function versionChunks(client, id) {
  return data(client.from("knowledge_chunks").select("id, chunk_index, chunk_text, embedding")
    .eq("document_id", id).order("chunk_index"));
}

async function pointer(logicalId) {
  const parent = await data(fixture.admin.from("knowledge_logical_documents")
    .select("current_version_id").eq("id", logicalId).single());
  return parent.current_version_id;
}

function setPointer(logicalId, versionId, client = fixture.admin) {
  return client.from("knowledge_logical_documents").update({ current_version_id: versionId })
    .eq("id", logicalId);
}

test("populated upgrade preserves IDs, vectors, distinct duplicate titles and hidden retryable imports", async () => {
  const { a, b } = fixture.users;
  const migrated = await Promise.all(legacy.map(version));
  assert.equal(new Set(migrated.map((row) => row.logical_document_id)).size, 4);
  assert.deepEqual(migrated.map((row) => row.status), ["complete", "complete", "failed", "processing"]);
  assert.deepEqual(migrated.map((row) => row.provenance), [
    "legacy_reconstructed", "legacy_reconstructed", "legacy_pending", "legacy_pending"
  ]);
  assert.equal(migrated[0].canonical_content, "Legacy alpha beta");
  assert.equal(migrated[0].content_hash, createHash("sha256").update("Legacy alpha beta").digest("hex"));
  assert.equal(migrated[1].canonical_content, "Distinct equal-title artifact");
  assert.deepEqual(await Promise.all(migrated.map((row) => pointer(row.logical_document_id))),
    [legacy[0], legacy[1], null, null]);

  const before = await versionChunks(a.client, legacy[0]);
  assert.deepEqual(before.map((row) => row.id), [83001, 83002]);
  assert.equal(JSON.parse(before[0].embedding)[2], 1);
  assert.deepEqual(await versionChunks(b.client, legacy[0]), []);
  for (const id of legacy.slice(2)) {
    assert.deepEqual(await versionChunks(a.client, id), []);
    assert.deepEqual(await data(a.client.from("knowledge_documents").select("canonical_content").eq("id", id)), []);
  }

  const library = await request("/documents");
  assert.deepEqual(library.documents.filter((doc) => doc.title === "Legacy SOP.pdf")
    .map((doc) => doc.versionId).sort(), legacy.slice(0, 2));
  const vectorMatches = await fixture.retrieve(a.client, fixture.organizations.a,
    [0, 0, 1, ...new Array(1533).fill(0)]);
  assert.equal(vectorMatches.filter((row) => row.version_id === legacy[0]).length, 2);

  for (const [n, char] of [[2, "r"], [3, "p"]]) {
    const prior = migrated[n];
    const result = await ingestDocument(a.client, {
      organizationId: fixture.organizations.a,
      sourceName: prior.source_name,
      sourceHash: prior.source_hash,
      content: char.repeat(1000) + "Recovered legacy tail"
    });
    assert.equal(result.versionId, prior.id);
    assert.equal(result.logicalDocumentId, prior.logical_document_id);
    assert.equal(result.chunksProcessed, 1);
    assert.equal(await pointer(prior.logical_document_id), prior.id);
    const visible = await versionChunks(a.client, prior.id);
    assert.deepEqual(visible.map((row) => row.chunk_index), [0, 1]);
    assert.equal(visible[0].id, 83002 + n);
  }
});

test("revision indexing and retry preserve one current version and exact evidence provenance", async () => {
  const { a, b } = fixture.users;
  const current = fixture.documents.a;
  const logicalId = current.logical_document_id;
  const oldText = fixture.knowledge.a;
  const partOne = "SUCCESSOR_FIRST_SECTION " + "🙂".repeat(976);
  assert.equal(Array.from(partOne).length, 1000);
  const nextText = partOne + "SUCCESSOR_SECOND_SECTION";
  const next = await data(fixture.admin.from("knowledge_documents").insert({
    organization_id: fixture.organizations.a,
    logical_document_id: logicalId,
    base_version_id: current.id,
    source_name: `${fixture.titles.a}.pdf`,
    canonical_content: nextText,
    content_format: "markdown",
    provenance: "revision",
    expected_chunk_count: 2,
    processing_user_id: a.id
  }).select("id, content_hash").single());
  assert.equal(next.content_hash, createHash("sha256").update(nextText).digest("hex"));

  const begin = (client, content) => client.rpc("begin_knowledge_revision_indexing", {
    target_version_id: next.id, target_content: content
  }).single();
  const run = (attempt, rpc, params = {}) => a.client.rpc(rpc, {
    target_version_id: next.id, target_attempt_id: attempt.attempt_id, ...params
  });
  const invalid = await begin(b.client, nextText);
  assert.equal(invalid.error?.code, "42501");
  assert.ok((await begin(a.client, "different snapshot")).error);
  const stale = await data(begin(a.client, nextText));
  const active = await data(begin(a.client, nextText));
  assert.notEqual(stale.attempt_id, active.attempt_id);

  for (const [rpc, params] of [
    ["knowledge_ingestion_positions"],
    ["write_knowledge_chunk", { target_chunk_index: 0, target_embedding: fixture.embeddings.a }],
    ["fail_knowledge_ingestion", { target_error_code: "STALE" }],
    ["complete_knowledge_ingestion"]
  ]) {
    assert.equal((await run(stale, rpc, params)).error?.code, "42501");
  }
  assert.ok((await run(active, "complete_knowledge_ingestion")).error);
  assert.ok((await setPointer(logicalId, next.id)).error, "an incomplete version cannot be current");
  assert.ok((await setPointer(logicalId, fixture.documents.b.id)).error);
  const sameOrgOtherParent = await version(legacy[0]);
  assert.ok((await setPointer(logicalId, sameOrgOtherParent.id)).error);
  assert.equal((await setPointer(logicalId, next.id, a.client)).error?.code, "42501");
  assert.equal((await a.client.from("knowledge_documents").update({ canonical_content: "rewrite" })
    .eq("id", current.id)).error?.code, "42501");
  assert.ok((await fixture.admin.from("knowledge_documents").update({ canonical_content: "rewrite" })
    .eq("id", current.id)).error, "even the fixture role cannot rewrite an indexed snapshot");

  async function checkOldOnly() {
    assert.equal(await pointer(logicalId), current.id);
    assert.deepEqual(await versionChunks(a.client, next.id), []);
    assert.deepEqual(await data(a.client.from("knowledge_documents").select("canonical_content").eq("id", next.id)), []);
    const lib = await request("/documents");
    assert.equal(lib.documents.find((doc) => doc.id === logicalId).versionId, current.id);
    assert.equal(lib.documents.some((doc) => doc.versionId === next.id), false);
    const matches = await fixture.retrieve(a.client, fixture.organizations.a, createEmbedding(1, 0));
    assert.equal(matches.some((row) => row.version_id === current.id), true);
    assert.equal(matches.some((row) => row.version_id === next.id), false);
    const answer = await request("/ask", a, { question: "What procedure applies?" });
    assert.equal(answer.answer.includes(oldText), true);
    assert.equal(answer.answer.includes("SUCCESSOR_"), false);
    const evidence = answer.evidence.documents.find((doc) => doc.documentId === logicalId);
    assert.equal(evidence.versionId, current.id);
    assert.equal(JSON.stringify(answer.evidence).includes("SUCCESSOR_"), false);
    return evidence;
  }

  await checkOldOnly();
  await assert.rejects(indexRevision(a.client, {
    versionId: next.id, content: nextText, failAfterChunk: 1
  }), { code: "TEST_INGESTION_FAILURE" });
  assert.equal((await version(next.id)).status, "failed");
  const partial = await versionChunks(fixture.admin, next.id);
  assert.equal(partial.length, 1);
  assert.equal(partial[0].chunk_text, partOne);
  await checkOldOnly();

  const retried = await indexRevision(a.client, { versionId: next.id, content: nextText });
  assert.equal(retried.status, "complete");
  assert.equal(retried.chunksProcessed, 1);
  assert.equal((await indexRevision(a.client, { versionId: next.id, content: nextText })).reused, true);
  const indexed = await versionChunks(fixture.admin, next.id);
  assert.deepEqual(indexed.map((row) => row.chunk_index), [0, 1]);
  assert.equal(indexed[0].id, partial[0].id);
  const previousEvidence = await checkOldOnly();

  // Fixture authority emulates a switch. No application publication RPC exists.
  await data(setPointer(logicalId, next.id));
  assert.equal(await pointer(logicalId), next.id);
  assert.deepEqual(await versionChunks(a.client, current.id), []);
  assert.deepEqual(await versionChunks(b.client, next.id), []);
  const historic = await version(current.id);
  assert.equal(historic.canonical_content, oldText);
  const library = await request("/documents");
  assert.equal(library.documents.find((doc) => doc.id === logicalId).versionId, next.id);
  const answer = await request("/ask", a, { question: "What procedure applies?" });
  assert.equal(answer.evidence.documents.find((doc) => doc.documentId === logicalId).versionId, next.id);
  assert.equal(answer.answer.includes("SUCCESSOR_SECOND_SECTION"), true);
  assert.equal(answer.answer.includes(oldText), false);
  assert.equal(previousEvidence.versionId, current.id);
  assert.equal(previousEvidence.excerpts[0].text, oldText);
});

// Encode a small, self-contained PDF so this path exercises the actual PDF
// parser and multipart upload without relying on external files.
function examplePdf(text) {
  const stream = `BT /F1 12 Tf 24 100 Td (${text}) Tj ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Blob([pdf], { type: "application/pdf" });
}

test("first PDF upload is visible, same bytes retry is a no-op, and new bytes never replace by name", async (t) => {
  const parents = new Set();
  t.after(async () => {
    if (parents.size) await data(fixture.admin.from("knowledge_logical_documents").delete().in("id", [...parents]));
  });

  async function upload(text) {
    const form = new FormData();
    form.append("pdf", examplePdf(text), "Shared Name.pdf");
    const response = await fetch(app.baseUrl + "/pdf/upload", {
      method: "POST",
      headers: { Authorization: `Bearer ${fixture.users.a.accessToken}` },
      body: form
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    parents.add(result.document.logicalDocumentId);
    return result.document;
  }

  const first = await upload("Original import content");
  const repeat = await upload("Original import content");
  const second = await upload("Different import content");
  assert.equal(first.status, "complete");
  assert.equal(repeat.versionId, first.versionId);
  assert.equal(repeat.reused, true);
  assert.equal(repeat.chunksProcessed, 0);
  assert.notEqual(second.logicalDocumentId, first.logicalDocumentId);
  const { documents } = await request("/documents");
  assert.deepEqual(documents.filter((doc) => doc.title === "Shared Name.pdf")
    .map((doc) => doc.versionId).sort(), [first.versionId, second.versionId].sort());
});
