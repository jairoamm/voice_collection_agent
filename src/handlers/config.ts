import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { parseIntegrationSecrets, type IntegrationSecrets } from "../app/secrets.js";

/** Secrets are re-read every few minutes, so keys added after a deploy apply without redeploying. */
const SECRETS_TTL_MS = 5 * 60 * 1000;

const client = new SecretsManagerClient({});
let cached: { at: number; value: Promise<IntegrationSecrets> } | undefined;

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

/** `refresh` skips the cache, e.g. when a webhook arrives signed with a secret rotated a moment ago. */
export function loadSecrets(options: { refresh?: boolean } = {}): Promise<IntegrationSecrets> {
  if (options.refresh || !cached || Date.now() - cached.at > SECRETS_TTL_MS) {
    const value = client
      .send(new GetSecretValueCommand({ SecretId: requireEnv("SECRET_ARN") }))
      .then((result) => {
        if (!result.SecretString) throw new Error("Integration secret has no SecretString");
        return parseIntegrationSecrets(result.SecretString);
      })
      .catch((error: unknown) => {
        cached = undefined;
        throw error;
      });
    cached = { at: Date.now(), value };
  }
  return cached.value;
}
