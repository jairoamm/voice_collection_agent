import type { ElevenLabsKnowledgeBase, KnowledgeBaseFile } from "../adapters/elevenlabs-kb.js";
import { log } from "../logger.js";
import type { Store } from "../store/store.js";

/**
 * Keeps both knowledge bases in sync with S3, the source of truth:
 *   customer-faq/        -> ElevenLabs knowledge base (pushed through the API; the bucket stays private)
 *   internal-playbooks/  -> Amazon Bedrock Knowledge Bases (native ingestion job)
 */
export const CUSTOMER_FAQ_PREFIX = "customer-faq/";
export const INTERNAL_PLAYBOOKS_PREFIX = "internal-playbooks/";

const SUPPORTED = /\.(md|markdown|txt|html?|pdf|docx|epub)$/i;

export interface ObjectChange {
  key: string;
  removed: boolean;
  /** S3 version id (versioned bucket) or ETag; used to skip duplicate deliveries. */
  version: string;
}

export interface SyncDeps {
  store: Store;
  readObject(key: string): Promise<KnowledgeBaseFile>;
  elevenLabs?: { client: ElevenLabsKnowledgeBase; folderId: string };
  startPlaybookIngestion(): Promise<void>;
}

export type SyncResult = "created" | "updated" | "deleted" | "skipped" | "ingestion_started";

/** The part of an S3 EventBridge event ("Object Created" / "Object Deleted") this sync needs. */
export interface S3ObjectEventDetail {
  bucket: { name: string };
  object: { key: string; "version-id"?: string; etag?: string; sequencer?: string };
}

export function changeFromEvent(detailType: string, detail: S3ObjectEventDetail): ObjectChange {
  return {
    // EventBridge delivers the key URL-encoded, like S3 notifications.
    key: decodeURIComponent(detail.object.key.replace(/\+/g, " ")),
    removed: detailType === "Object Deleted",
    version: detail.object["version-id"] ?? detail.object.etag ?? detail.object.sequencer ?? "unknown",
  };
}

export async function syncCustomerFaq(change: ObjectChange, deps: SyncDeps): Promise<SyncResult> {
  if (!SUPPORTED.test(change.key)) return "skipped";
  if (!deps.elevenLabs) {
    log("warn", "ElevenLabs sync not configured yet; skipping", { key: change.key });
    return "skipped";
  }
  const { client, folderId } = deps.elevenLabs;
  const mapping = await deps.store.getKbMapping(change.key);

  if (change.removed) {
    if (!mapping) return "skipped";
    await client.deleteDocument(mapping.documentId);
    await deps.store.deleteKbMapping(change.key);
    return "deleted";
  }
  if (mapping?.sourceVersion === change.version) return "skipped";

  const file = await deps.readObject(change.key);
  const updatedAt = new Date().toISOString();
  if (mapping) {
    await client.replaceFile(mapping.documentId, file);
    await deps.store.saveKbMapping({ ...mapping, sourceVersion: change.version, updatedAt });
    return "updated";
  }
  const documentId = await client.createFile(file, folderId);
  await deps.store.saveKbMapping({ s3Key: change.key, documentId, sourceVersion: change.version, updatedAt });
  return "created";
}

export async function applyChange(change: ObjectChange, deps: SyncDeps): Promise<SyncResult> {
  if (change.key.startsWith(CUSTOMER_FAQ_PREFIX)) return syncCustomerFaq(change, deps);
  if (change.key.startsWith(INTERNAL_PLAYBOOKS_PREFIX)) {
    await deps.startPlaybookIngestion();
    return "ingestion_started";
  }
  return "skipped";
}

export function contentTypeFor(key: string): string {
  if (/\.pdf$/i.test(key)) return "application/pdf";
  if (/\.html?$/i.test(key)) return "text/html";
  if (/\.docx$/i.test(key)) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (/\.(md|markdown)$/i.test(key)) return "text/markdown";
  return "text/plain";
}
