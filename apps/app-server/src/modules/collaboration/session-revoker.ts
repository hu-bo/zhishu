export type CollaborationSessionRevoker = {
  revokeDocumentSessions(documentId: string, generationId: string, userId?: number): void;
};
