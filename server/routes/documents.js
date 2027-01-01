/******************************************************************************
 * File: documents.js
 * Layer: API Route
 * Responsibility:
 * Returns the organization's indexed document catalog with extracted metadata,
 * document sections, and relationship data for browsing and inspection.
 *
 * Security:
 * Access requires an authenticated Supabase user. Authentication is enforced
 * before the route uses the request-scoped Supabase client. PostgreSQL RLS
 * and the explicit organization predicate constrain the returned knowledge.
 *
 * Availability:
 * Only chunks belonging to a current, database-verified complete version are exposed
 * through the organizational document library.
 ******************************************************************************/

const express = require("express");

const {
  requireAuthenticatedUser
} = require("../middleware/authenticate");

const {
  extractDocumentMetadata,
  extractDocumentSections
} = require("../services/documentMetadataService");

const {
  getRelatedDocuments
} = require("../services/knowledgeRelationshipService");

const router = express.Router();

/******************************************************************************
 * Routes
 ******************************************************************************/

router.get(
  "/",
  requireAuthenticatedUser,
  async (req, res) => {
    try {
      const { data, error } = await req.supabase
        .from("knowledge_documents")
        .select(`
          id, logical_document_id, source_name, provenance, canonical_content,
          chunks:knowledge_chunks!knowledge_chunks_document_id_fkey(id, title, chunk_text, chunk_index)
        `)
        .eq("organization_id", req.organizationId)
        .eq("status", "complete");

      if (error) throw error;

      const documents = data.map((version) => {
        const document = {
          id: version.logical_document_id,
          versionId: version.id,
          title: version.source_name,
          provenance: version.provenance,
          chunks: version.chunks.sort((a, b) => a.chunk_index - b.chunk_index)
        };
        const combinedText = version.canonical_content;

        const metadata = extractDocumentMetadata({
          title: document.title,
          chunkText: combinedText,
          chunkCount: document.chunks.length
        });

        return {
          id: document.id,
          versionId: document.versionId,
          provenance: document.provenance,
          title: document.title,

          chunks: document.chunks.length,

          department: metadata.department,
          owner: metadata.owner,
          status: metadata.status,
          revision: metadata.revision,
          effectiveDate: metadata.effectiveDate,
          purpose: metadata.purpose,

          relatedPolicies: metadata.relatedPolicies,
          sectionHeadings: metadata.sectionHeadings,

          sections: extractDocumentSections(document.chunks),

          relatedDocuments: getRelatedDocuments(document.title)
        };
      });

      documents.sort((a, b) =>
        a.title.localeCompare(b.title)
      );

      res.json({
        success: true,
        documents
      });

    } catch (error) {
      console.error("DOCUMENTS ERROR:", error);

      res.status(500).json({
        success: false,
        error: "Unable to retrieve the document library"
      });
    }
  }
);

module.exports = router;
