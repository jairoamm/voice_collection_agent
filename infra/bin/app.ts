/** CDK entry point. Deploys the demo backend to the account of the AWS profile in use. */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { environments, parseCidrs, parseDemoEmail } from "../lib/config/environments.js";
import { CollectionsBackendStack } from "../lib/stacks/collections-backend-stack.js";

// Personal settings (DEMO_EMAIL) live in the repository's gitignored .env, not in code.
const dotEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(dotEnv)) process.loadEnvFile(dotEnv);

const app = new App();
const base = environments.demo;
const operatorCidrs = parseCidrs(app.node.tryGetContext("operatorCidrs"));
const demoEmail = parseDemoEmail(process.env["DEMO_EMAIL"]);
new CollectionsBackendStack(app, "VelaCollectionsBackendStack", {
  description: "Vela Recovery ElevenLabs agent demo backend (MCP server, call state, knowledge sync)",
  env: { account: process.env["CDK_DEFAULT_ACCOUNT"], region: base.region },
  config: { ...base, operatorCidrs, demoEmail },
});
