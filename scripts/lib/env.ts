import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Loads ./.env (gitignored) into process.env if present. Values already in the environment win. */
export function loadDotEnv(): void {
  const file = `${ROOT}.env`;
  if (existsSync(file)) process.loadEnvFile(file);
}

export interface StackOutputs {
  McpUrl: string;
  PaymentsStatusBaseUrl: string;
  TableName: string;
  SecretArn: string;
  KnowledgeBucketName: string;
  KnowledgeBaseId: string;
  DataSourceId: string;
}

/** Reads the outputs written by `npm run infra:deploy` (cdk deploy --outputs-file). */
export function readStackOutputs(): StackOutputs {
  const file = `${ROOT}infra/cdk-outputs.json`;
  if (!existsSync(file)) throw new Error("infra/cdk-outputs.json not found. Run `npm run infra:deploy` first.");
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, Partial<StackOutputs>>;
  const outputs = parsed["VelaCollectionsBackendStack"];
  const keys: Array<keyof StackOutputs> = ["McpUrl", "PaymentsStatusBaseUrl", "TableName", "SecretArn", "KnowledgeBucketName", "KnowledgeBaseId", "DataSourceId"];
  for (const key of keys) if (!outputs?.[key]) throw new Error(`Stack output ${key} is missing from infra/cdk-outputs.json`);
  return outputs as StackOutputs;
}
