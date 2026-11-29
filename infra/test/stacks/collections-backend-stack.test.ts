import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { environments } from "../../lib/config/environments.js";
import { API_TLS_POLICY, CollectionsBackendStack } from "../../lib/stacks/collections-backend-stack.js";

let template: Template;

beforeAll(() => {
  // Same feature flags as `cdk synth` (e.g. access logs delivered through a bucket policy, not ACLs).
  const cdkJson = JSON.parse(readFileSync(new URL("../../cdk.json", import.meta.url), "utf8")) as { context: Record<string, unknown> };
  const app = new App({ context: cdkJson.context });
  const stack = new CollectionsBackendStack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
    config: { ...environments.demo, operatorCidrs: [], demoEmail: "demo@example.com" },
  });
  template = Template.fromStack(stack);
});

describe("CollectionsBackendStack email", () => {
  it("should create one SES identity, for the demo inbox", () => {
    template.resourceCountIs("AWS::SES::EmailIdentity", 1);
    template.hasResourceProperties("AWS::SES::EmailIdentity", { EmailIdentity: "demo@example.com" });
  });

  it("should let the API send email only from the verified demo identity", () => {
    const sesStatements = statements("AWS::IAM::Policy", (p) => p["PolicyDocument"]).filter((s) => JSON.stringify(s.Action).includes("ses:"));
    expect(sesStatements).toHaveLength(1);
    expect(sesStatements[0]!.Action).toBe("ses:SendEmail");
    expect(JSON.stringify(sesStatements[0]!.Resource)).toContain(":identity/demo@example.com");
    expect(JSON.stringify(sesStatements[0]!.Resource)).not.toContain("*");
  });

  it("should send arrangement emails from and to the demo inbox", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: { Variables: Match.objectLike({ EMAIL_FROM: "Vela Recovery <demo@example.com>", EMAIL_REDIRECT_TO: "demo@example.com" }) },
    });
  });
});


type Statement = { Effect: string; Action: string | string[]; Resource?: unknown; Principal?: unknown; Condition?: unknown };

function statements(resourceType: string, documentPath: (props: Record<string, unknown>) => unknown): Statement[] {
  return Object.values(template.findResources(resourceType)).flatMap((resource) => {
    const document = documentPath(resource["Properties"] as Record<string, unknown>) as { Statement?: Statement[] } | undefined;
    return document?.Statement ?? [];
  });
}

describe("CollectionsBackendStack security baseline", () => {
  it("should block public access, encrypt and enforce TLS on every bucket", () => {
    const buckets = template.findResources("AWS::S3::Bucket");
    expect(Object.keys(buckets).length).toBe(2);
    for (const bucket of Object.values(buckets)) {
      expect(bucket["Properties"]["PublicAccessBlockConfiguration"]).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
      expect(bucket["Properties"]["BucketEncryption"]).toBeDefined();
    }
    const bucketPolicies = statements("AWS::S3::BucketPolicy", (p) => p["PolicyDocument"]);
    expect(bucketPolicies.filter((s) => s.Effect === "Deny" && JSON.stringify(s.Condition).includes("aws:SecureTransport"))).toHaveLength(2);
  });

  it("should version the knowledge bucket and send its access logs to the log bucket", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      VersioningConfiguration: { Status: "Enabled" },
      LoggingConfiguration: Match.objectLike({ DestinationBucketName: Match.anyValue() }),
      NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
    });
  });

  it("should encrypt the table and enable point-in-time recovery", () => {
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      SSESpecification: { SSEEnabled: true },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
    });
  });

  it("should only admit ElevenLabs egress IPs at the API and require modern TLS", () => {
    const api = Object.values(template.findResources("AWS::ApiGateway::RestApi"))[0]!["Properties"];
    expect(api["SecurityPolicy"]).toBe(API_TLS_POLICY);
    expect(api["EndpointAccessMode"]).toBe("STRICT");
    const policy = api["Policy"]["Statement"] as Statement[];
    expect(policy).toHaveLength(1);
    expect(policy[0]!.Condition).toEqual({ IpAddress: { "aws:SourceIp": environments.demo.elevenLabsEgressCidrs } });
  });

  it("should write API access logs with a retention period and throttle the stage", () => {
    template.hasResourceProperties("AWS::ApiGateway::Stage", {
      AccessLogSetting: Match.objectLike({ DestinationArn: Match.anyValue() }),
      MethodSettings: Match.arrayWith([Match.objectLike({ ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20, LoggingLevel: "OFF" })]),
    });
    for (const group of Object.values(template.findResources("AWS::Logs::LogGroup"))) {
      expect(group["Properties"]["RetentionInDays"]).toBe(30);
    }
  });

  it("should not create Lambda function URLs or other public entry points", () => {
    template.resourceCountIs("AWS::Lambda::Url", 0);
    template.resourceCountIs("AWS::CloudFront::Distribution", 0);
    template.resourceCountIs("AWS::ApiGatewayV2::Api", 0);
  });

  it("should never grant IAM permissions on '*' actions or resources", () => {
    const iamStatements = [
      ...statements("AWS::IAM::Policy", (p) => p["PolicyDocument"]),
      ...Object.values(template.findResources("AWS::IAM::Role")).flatMap(
        (role) => ((role["Properties"]["Policies"] as Array<{ PolicyDocument: { Statement: Statement[] } }> | undefined) ?? []).flatMap((p) => p.PolicyDocument.Statement),
      ),
    ];
    expect(iamStatements.length).toBeGreaterThan(0);
    for (const statement of iamStatements) {
      const actions = ([] as string[]).concat(statement.Action);
      expect(actions).not.toContain("*");
      expect(actions.every((a) => !a.endsWith(":*"))).toBe(true);
      expect(([] as unknown[]).concat(statement.Resource ?? [])).not.toContain("*");
    }
  });

  it("should allow exactly the three ElevenLabs routes in the API resource policy", () => {
    const api = Object.values(template.findResources("AWS::ApiGateway::RestApi"))[0]!["Properties"];
    const policy = api["Policy"]["Statement"] as Statement[];
    expect([...(policy[0]!.Resource as string[])].sort()).toEqual(
      ["execute-api:/*/GET/payments/checkout/sessions/*", "execute-api:/*/POST/mcp", "execute-api:/*/POST/webhooks/elevenlabs"].sort(),
    );
  });
  it("should give the contact strategy read-only access to the CRM call log", () => {
    const fns = template.findResources("AWS::Lambda::Function");
    const [id] = Object.entries(fns).find(([, fn]) => String(fn["Properties"]["Description"] ?? "").includes("contact strategy"))!;
    const roleRef = JSON.stringify(fns[id]!["Properties"]["Role"]);
    const policies = Object.values(template.findResources("AWS::IAM::Policy")).filter((p) =>
      JSON.stringify(p["Properties"]["Roles"]).includes(roleRef.replace(/.*"(\w+ServiceRole\w*)".*/, "$1")),
    );
    const actions = policies.flatMap((p) => (p["Properties"]["PolicyDocument"]["Statement"] as Statement[]).flatMap((st) => ([] as string[]).concat(st.Action)));
    expect(actions).toEqual(["dynamodb:Query"]);
  });
  it("should keep the contact strategy off the API: three routes, and API Gateway may invoke only the API function", () => {
    template.resourceCountIs("AWS::ApiGateway::Method", 3);
    const contactStrategyIds = Object.entries(template.findResources("AWS::Lambda::Function"))
      .filter(([, fn]) => String(fn["Properties"]["Description"] ?? "").includes("contact strategy"))
      .map(([id]) => id);
    expect(contactStrategyIds).toHaveLength(1);
    for (const permission of Object.values(template.findResources("AWS::Lambda::Permission"))) {
      if (permission["Properties"]["Principal"] !== "apigateway.amazonaws.com") continue;
      expect(JSON.stringify(permission["Properties"]["FunctionName"])).not.toContain(contactStrategyIds[0]!);
    }
  });
  it("should run the functions on Node.js 24 with arm64", () => {
    const functions = Object.values(template.findResources("AWS::Lambda::Function")).filter((fn) =>
      String(fn["Properties"]["Description"] ?? "").includes("Vela") || String(fn["Properties"]["Description"] ?? "").includes("knowledge"),
    );
    expect(functions).toHaveLength(3);
    for (const fn of functions) {
      expect(fn["Properties"]["Runtime"]).toBe("nodejs24.x");
      expect(fn["Properties"]["Architectures"]).toEqual(["arm64"]);
    }
  });

  it("should store vectors in S3 Vectors and index only the internal playbooks prefix", () => {
    template.hasResourceProperties("AWS::Bedrock::KnowledgeBase", {
      StorageConfiguration: Match.objectLike({ Type: "S3_VECTORS" }),
    });
    template.hasResourceProperties("AWS::Bedrock::DataSource", {
      DataSourceConfiguration: Match.objectLike({ S3Configuration: Match.objectLike({ InclusionPrefixes: ["internal-playbooks/"] }) }),
    });
  });
});
