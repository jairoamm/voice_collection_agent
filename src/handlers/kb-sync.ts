import { BedrockAgentClient, ConflictException, StartIngestionJobCommand } from "@aws-sdk/client-bedrock-agent";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { EventBridgeEvent } from "aws-lambda";
import { ElevenLabsKnowledgeBaseClient } from "../adapters/elevenlabs-kb.js";
import { errorDetails, log } from "../logger.js";
import { applyChange, changeFromEvent, contentTypeFor, type S3ObjectEventDetail } from "../kb-sync/sync.js";
import { DynamoStore } from "../store/dynamo-store.js";
import { loadSecrets, requireEnv } from "./config.js";

const s3 = new S3Client({});
const bedrock = new BedrockAgentClient({});
const store = new DynamoStore(requireEnv("TABLE_NAME"));
const bucket = requireEnv("KNOWLEDGE_BUCKET");
const knowledgeBaseId = requireEnv("KNOWLEDGE_BASE_ID");
const dataSourceId = requireEnv("DATA_SOURCE_ID");

async function readObject(key: string): Promise<{ fileName: string; contentType: string; bytes: Uint8Array }> {
  const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!result.Body) throw new Error(`Empty S3 object ${key}`);
  return { fileName: key.split("/").pop() ?? key, contentType: contentTypeFor(key), bytes: await result.Body.transformToByteArray() };
}

/**
 * Starts a Bedrock ingestion job. If one is already running, the error is rethrown so EventBridge
 * retries the event later and the newest documents still get indexed.
 */
async function startPlaybookIngestion(): Promise<void> {
  try {
    const result = await bedrock.send(new StartIngestionJobCommand({ knowledgeBaseId, dataSourceId }));
    log("info", "Bedrock ingestion started", { ingestionJobId: result.ingestionJob?.ingestionJobId });
  } catch (error) {
    if (error instanceof ConflictException) log("warn", "Bedrock ingestion already running; EventBridge will retry", {});
    throw error;
  }
}

/** Target of the EventBridge rule for "Object Created" / "Object Deleted" events on the knowledge bucket. */
export async function handler(event: EventBridgeEvent<string, S3ObjectEventDetail>): Promise<void> {
  const change = changeFromEvent(event["detail-type"], event.detail);
  if (event.detail.bucket.name !== bucket) {
    log("warn", "Ignoring event for another bucket", { bucket: event.detail.bucket.name });
    return;
  }
  const secrets = await loadSecrets();
  const elevenLabs =
    secrets.elevenLabsApiKey && secrets.elevenLabsKbFolderId
      ? { client: new ElevenLabsKnowledgeBaseClient(secrets.elevenLabsApiKey), folderId: secrets.elevenLabsKbFolderId }
      : undefined;
  try {
    const result = await applyChange(change, { store, readObject, elevenLabs, startPlaybookIngestion });
    log("info", "Knowledge sync processed", { key: change.key, result });
  } catch (error) {
    log("error", "Knowledge sync failed", { key: change.key, ...errorDetails(error) });
    throw error;
  }
}
