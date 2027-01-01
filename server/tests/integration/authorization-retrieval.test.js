const assert = require("node:assert/strict");

const {
  after,
  before,
  test
} = require("node:test");

const {
  createAuthorizationFixture
} = require(
  "./support/authorization-fixture"
);

let fixture;

before(async () => {
  fixture =
    await createAuthorizationFixture({
      prefix: "RETRIEVAL"
    });
});

after(async () => {
  await fixture.cleanup();
});

test(
  "User A retrieves Organization A knowledge but not Organization B knowledge",
  async () => {
    const allowed =
      await fixture.retrieve(
        fixture.users.a.client,
        fixture.organizations.a,
        fixture.embeddings.a
      );

    const denied =
      await fixture.retrieve(
        fixture.users.a.client,
        fixture.organizations.b,
        fixture.embeddings.b
      );

    assert.deepEqual(
      allowed.map((row) => row.title),
      [fixture.titles.a]
    );

    assert.deepEqual(denied, []);
  }
);

test(
  "User B retrieves Organization B knowledge but not Organization A knowledge",
  async () => {
    const allowed =
      await fixture.retrieve(
        fixture.users.b.client,
        fixture.organizations.b,
        fixture.embeddings.b
      );

    const denied =
      await fixture.retrieve(
        fixture.users.b.client,
        fixture.organizations.a,
        fixture.embeddings.a
      );

    assert.deepEqual(
      allowed.map((row) => row.title),
      [fixture.titles.b]
    );

    assert.deepEqual(denied, []);
  }
);

test(
  "Authenticated user without membership retrieves no organizational knowledge",
  async () => {
    const rowsA =
      await fixture.retrieve(
        fixture.users.noMembership.client,
        fixture.organizations.a,
        fixture.embeddings.a
      );

    const rowsB =
      await fixture.retrieve(
        fixture.users.noMembership.client,
        fixture.organizations.b,
        fixture.embeddings.b
      );

    assert.deepEqual(rowsA, []);
    assert.deepEqual(rowsB, []);
  }
);

test(
  "Document rows are visible only within the authenticated organization",
  async () => {
    async function visibleRows(client) {
      const {
        data,
        error
      } = await client
        .from("knowledge_chunks")
        .select(
          "title, organization_id"
        )
        .in(
          "title",
          Object.values(fixture.titles)
        )
        .order(
          "title",
          {
            ascending: true
          }
        );

      assert.equal(
        error,
        null,
        error?.message
      );

      return data;
    }

    const rowsA =
      await visibleRows(
        fixture.users.a.client
      );

    const rowsB =
      await visibleRows(
        fixture.users.b.client
      );

    const rowsWithoutMembership =
      await visibleRows(
        fixture.users.noMembership.client
      );

    assert.deepEqual(
      rowsA,
      [
        {
          title: fixture.titles.a,
          organization_id:
            fixture.organizations.a
        }
      ]
    );

    assert.deepEqual(
      rowsB,
      [
        {
          title: fixture.titles.b,
          organization_id:
            fixture.organizations.b
        }
      ]
    );

    assert.deepEqual(
      rowsWithoutMembership,
      []
    );
  }
);

async function beginDocument(client, organizationId, title) {
  const { data, error } = await client.rpc("begin_knowledge_ingestion", {
    target_organization_id: organizationId,
    target_source_name: `${title}.pdf`,
    target_source_hash: title,
    target_content: `Content for ${title}`
  }).single();
  assert.equal(error, null, error?.message);
  return data;
}

function writeChunk(client, version) {
  return client.rpc("write_knowledge_chunk", {
    target_version_id: version.document_id,
    target_attempt_id: version.attempt_id,
    target_chunk_index: 0,
    target_embedding: fixture.embeddings.a
  });
}

async function cleanupImports(versions) {
  const { error } = await fixture.admin.from("knowledge_logical_documents").delete()
    .in("id", versions.map((version) => version.logical_document_id));
  assert.equal(error, null, error?.message);
}

test("Authorized insertion preserves organization provenance", async (t) => {
  const imports = [];
  t.after(() => cleanupImports(imports));
  for (const label of ["a", "b"]) {
    const client = fixture.users[label].client;
    const organization = fixture.organizations[label];
    const title = `INSERT_${label}_SENTINEL_${fixture.runId}`;
    const version = await beginDocument(client, organization, title);
    imports.push(version);
    const { data: inserted, error } = await writeChunk(client, version);
    assert.equal(error, null, error?.message);
    assert.equal(inserted, true);

    const query = (reader) => reader.from("knowledge_chunks")
      .select("title, organization_id, chunk_text")
      .eq("document_id", version.document_id);
    const { data: privateRows, error: privateError } = await query(client);
    assert.equal(privateError, null, privateError?.message);
    assert.deepEqual(privateRows, []);
    const { data: rows, error: adminError } = await query(fixture.admin);
    assert.equal(adminError, null, adminError?.message);
    assert.deepEqual(rows, [{
      title: `${title}.pdf - Part 1`,
      organization_id: organization,
      chunk_text: `Content for ${title}`
    }]);
  }
});

test("Cross-organization insertion is denied in both directions", async (t) => {
  const imports = [];
  t.after(() => cleanupImports(imports));
  for (const [owner, other] of [["a", "b"], ["b", "a"]]) {
    const title = `CROSS_${owner}_SENTINEL_${fixture.runId}`;
    const version = await beginDocument(fixture.users[owner].client, fixture.organizations[owner], title);
    imports.push(version);
    const client = fixture.users[other].client;
    const { error } = await writeChunk(client, version);
    assert.equal(error?.code, "42501");

    const { error: directError } = await client.from("knowledge_chunks").insert({
      document_id: version.document_id,
      organization_id: fixture.organizations[owner],
      chunk_index: 0,
      chunk_text: title,
      title
    });
    assert.equal(directError?.code, "42501");

    const { data, error: adminError } = await fixture.admin.from("knowledge_chunks")
      .select("id").eq("document_id", version.document_id);
    assert.equal(adminError, null, adminError?.message);
    assert.deepEqual(data, []);
  }
});
