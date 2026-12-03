import type { DocumentContent } from "./schema.js";

export type DocumentMentionReference = { userId: number; blockId: string };
/** One occurrence per member and containing text block; labels never act as identities. */
export function collectDocumentMentions(content: DocumentContent): DocumentMentionReference[] {
  const found = new Map<string, DocumentMentionReference>();
  const pending: { node: unknown; blockId?: string }[] = [{ node: content }];
  while (pending.length) {
    const entry = pending.pop()!;
    if (!entry.node || typeof entry.node !== "object" || Array.isArray(entry.node)) continue;
    const node = entry.node as {
      type?: string;
      attrs?: { userId?: number; blockId?: string };
      content?: unknown[];
    };
    const blockId = node.attrs?.blockId ?? entry.blockId;
    if (node.type === "mention" && blockId && node.attrs?.userId) {
      const reference = { userId: node.attrs.userId, blockId };
      found.set(JSON.stringify([blockId, reference.userId]), reference);
    }
    for (const child of node.content ?? []) pending.push({ node: child, blockId });
  }
  return [...found.values()];
}
