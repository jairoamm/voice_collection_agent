/**
 * Uploads ./knowledge to the private knowledge bucket. Each upload emits an EventBridge event that the
 * sync Lambda turns into an ElevenLabs knowledge base update (customer-faq/) or a Bedrock ingestion
 * (internal-playbooks/).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { contentTypeFor } from "../src/kb-sync/sync.js";
import { loadDotEnv, readStackOutputs, ROOT } from "./lib/env.js";

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

async function main(): Promise<void> {
  loadDotEnv();
  const { KnowledgeBucketName } = readStackOutputs();
  const base = join(ROOT, "knowledge");
  const s3 = new S3Client({});
  for (const file of listFiles(base)) {
    const key = relative(base, file).split("\\").join("/");
    const contentType = key.endsWith(".json") ? "application/json" : contentTypeFor(key);
    await s3.send(new PutObjectCommand({ Bucket: KnowledgeBucketName, Key: key, Body: readFileSync(file), ContentType: contentType }));
    console.log(`Uploaded s3://${KnowledgeBucketName}/${key}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
