import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

const client = new SecretsManagerClient({});

export async function readSecretJson(secretArn: string): Promise<Record<string, string>> {
  const result = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
  if (!result.SecretString) throw new Error("Secret has no SecretString");
  return JSON.parse(result.SecretString) as Record<string, string>;
}

/** Merges values into the secret JSON. Keys with undefined values are left untouched. */
export async function mergeSecretJson(secretArn: string, values: Record<string, string | undefined>): Promise<string[]> {
  const current = await readSecretJson(secretArn);
  const changed: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "" && current[key] !== value) {
      current[key] = value;
      changed.push(key);
    }
  }
  if (changed.length > 0) await client.send(new PutSecretValueCommand({ SecretId: secretArn, SecretString: JSON.stringify(current) }));
  return changed;
}
