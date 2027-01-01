function buildEvidenceSet(question, matches) {
  const grouped = new Map();

  for (const match of matches) {
    const versionId = match.version_id;
    if (!grouped.has(versionId)) {
      grouped.set(versionId, {
        id: match.document_id,
        documentId: match.document_id,
        versionId,
        title: match.document_title,
        highestSimilarity: match.similarity,
        supportingSections: 0,
        excerpts: []
      });
    }
    const evidence = grouped.get(versionId);
    evidence.supportingSections++;
    evidence.highestSimilarity = Math.max(evidence.highestSimilarity, match.similarity);
    evidence.excerpts.push({
      id: match.id,
      similarity: match.similarity,
      text: match.chunk_text
    });
  }

  const documents = [...grouped.values()];
  const context = matches.map((match) => (
    `Document:
${match.document_title}
Version: ${match.version_id}

Content:
${match.chunk_text}`
  )).join("\n\n");

  return {
    question,
    documents,
    summary: {
      retrievedChunks: matches.length,
      uniqueDocuments: documents.length,
      supportingSections: matches.length
    },
    context
  };
}

module.exports = { buildEvidenceSet };
