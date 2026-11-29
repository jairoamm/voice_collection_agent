/**
 * Copies optional integration keys from .env into the stack's Secrets Manager secret.
 * Values are never printed; only the names of the keys that changed.
 */
import { loadDotEnv, readStackOutputs } from "./lib/env.js";
import { mergeSecretJson } from "./lib/secret.js";

async function main(): Promise<void> {
  loadDotEnv();
  const { SecretArn } = readStackOutputs();
  const stripeKey = process.env["STRIPE_SECRET_KEY"];
  if (stripeKey && !stripeKey.startsWith("sk_test_")) {
    throw new Error("STRIPE_SECRET_KEY must be a test-mode key (sk_test_...). Live keys are not allowed in this demo.");
  }
  const changed = await mergeSecretJson(SecretArn, {
    stripeSecretKey: stripeKey,
    elevenLabsApiKey: process.env["ELEVENLABS_API_KEY"],
  });
  console.log(changed.length ? `Updated secret keys: ${changed.join(", ")}` : "Secret already up to date.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
