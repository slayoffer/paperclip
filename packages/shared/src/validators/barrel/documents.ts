// Validators barrel part: Document anchors, annotations and work products.
// Re-exports only; the public surface is ./index.ts (SYNA-5827).

export {
  createDocumentAnnotationCommentSchema,
  createDocumentAnnotationThreadSchema,
  documentAnnotationAnchorConfidenceSchema,
  documentAnnotationAnchorSelectorSchema,
  documentAnnotationAnchorStateSchema,
  documentAnnotationTextPositionSelectorSchema,
  documentAnnotationTextQuoteSelectorSchema,
  documentAnnotationThreadStatusSchema,
  updateDocumentAnnotationThreadSchema,
  type CreateDocumentAnnotationComment,
  type CreateDocumentAnnotationThread,
  type UpdateDocumentAnnotationThread,
} from "../document-annotation.js";

export {
  createIssueWorkProductSchema,
  issueWorkProductMetadataSchema,
  updateIssueWorkProductSchema,
  attachmentArtifactWorkProductMetadataSchema,
  issueWorkProductTypeSchema,
  issueWorkProductStatusSchema,
  issueWorkProductReviewStateSchema,
  type CreateIssueWorkProduct,
  type IssueWorkProductMetadata,
  type UpdateIssueWorkProduct,
} from "../work-product.js";
