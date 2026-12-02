import type { DocumentContent } from "@zhishu/document-contracts";

export type DocumentAssetReference = { assetId: string; blockId: string; mediaType: string };

type ContentNode = {
  type?: unknown;
  text?: unknown;
  attrs?: { assetId?: unknown; blockId?: unknown; mediaType?: unknown } | null;
  content?: unknown;
};

const isAsset = (node: ContentNode) => node.type === "image" || node.type === "pdfAttachment";

/** Durable asset references use last-child-first DFS without allocating diagnostic paths. */
function* documentNodes(content: unknown): Generator<ContentNode> {
  const pending = [content];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) {
      pending.push(...value);
      continue;
    }
    const node = value as ContentNode;
    yield node;
    if (Array.isArray(node.content)) pending.push(...node.content);
  }
}

/** Import reports alone need source-ordered diagnostic locations, including malformed assets. */
export function inspectDocumentContent(content: unknown) {
  let blockCount = 0;
  const assetPaths: string[] = [];
  const pending: Array<{ value: unknown; path: string }> = [{ value: content, path: "$" }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (typeof current.value !== "object" || current.value === null) continue;
    if (Array.isArray(current.value)) {
      for (let index = current.value.length - 1; index >= 0; index -= 1)
        pending.push({ value: current.value[index], path: `${current.path}/${index}` });
      continue;
    }
    const node = current.value as ContentNode;
    if (typeof node.attrs?.blockId === "string") blockCount += 1;
    if (isAsset(node)) assetPaths.push(`${current.path}/attrs`);
    if (Array.isArray(node.content))
      for (let index = node.content.length - 1; index >= 0; index -= 1)
        pending.push({ value: node.content[index], path: `${current.path}/content/${index}` });
  }
  return { blockCount, assetCount: assetPaths.length, assetPaths };
}

export function collectAssetReferences(content: DocumentContent): DocumentAssetReference[] {
  const references: DocumentAssetReference[] = [];
  for (const node of documentNodes(content))
    if (
      isAsset(node) &&
      typeof node.attrs?.assetId === "string" &&
      typeof node.attrs.blockId === "string" &&
      typeof node.attrs.mediaType === "string"
    )
      references.push({
        assetId: node.attrs.assetId,
        blockId: node.attrs.blockId,
        mediaType: node.attrs.mediaType,
      });
  return references;
}
