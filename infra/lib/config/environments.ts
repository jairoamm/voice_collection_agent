/** Per-environment settings. Account comes from the AWS profile used to deploy, never hardcoded. */
export interface EnvironmentConfig {
  stage: "demo";
  region: string;
  /**
   * Only these source IPs can reach the API (resource policy). ElevenLabs publishes its static egress IPs
   * for webhooks, webhook tools and MCP requests: https://elevenlabs.io/docs/eleven-api/resources/ip-allowlisting
   */
  elevenLabsEgressCidrs: string[];
  /** Optional extra CIDRs (e.g. your own IP for smoke tests), passed with `-c operatorCidrs=a.b.c.d/32`. */
  operatorCidrs: string[];
  /** Local demo page (loopback only). Used for payment redirect URLs; never exposed by AWS. */
  demoPageBaseUrl: string;
  /**
   * Inbox that receives the demo customer's emails. In the SES sandbox it is also the sender. The stack creates
   * the SES identity, and SES emails a verification link to it on the first deploy. The address must not already
   * be an SES identity in this account and region. Read from DEMO_EMAIL in the repository's .env so a personal
   * address never lands in code.
   */
  demoEmail: string;
  embeddingModelId: string;
  embeddingDimensions: number;
  logRetentionDays: 30;
}

export const environments: Record<"demo", Omit<EnvironmentConfig, "operatorCidrs" | "demoEmail">> = {
  demo: {
    stage: "demo",
    region: "us-east-1",
    elevenLabsEgressCidrs: ["34.67.146.145/32", "34.59.11.47/32"],
    demoPageBaseUrl: "http://127.0.0.1:4173",
    embeddingModelId: "amazon.titan-embed-text-v2:0",
    embeddingDimensions: 1024,
    logRetentionDays: 30,
  },
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseDemoEmail(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!EMAIL.test(value)) throw new Error("DEMO_EMAIL is missing or invalid. Set it in the repository's .env file.");
  return value;
}

const CIDR = /^(\d{1,3}\.){3}\d{1,3}\/(3[0-2]|[12]?\d)$/;

export function parseCidrs(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === "") return [];
  const values = String(raw)
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  for (const value of values) {
    if (!CIDR.test(value)) throw new Error(`Invalid CIDR in operatorCidrs: ${value}`);
    if (value.endsWith("/0")) throw new Error("operatorCidrs must not open the API to the whole internet");
  }
  return values;
}
