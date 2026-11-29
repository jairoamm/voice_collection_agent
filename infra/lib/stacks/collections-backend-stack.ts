/**
 * Backend for the Vela Recovery voice agent: the MCP server, payment-status tool and post-call webhook behind a
 * REST API that only ElevenLabs can reach, call state and the CRM call log in DynamoDB, the knowledge pipeline (private S3 bucket synced to
 * the ElevenLabs knowledge base and to an Amazon Bedrock Knowledge Base on S3 Vectors), and the contact
 * strategy that ranks the call queue for the collector console.
 *
 * Exposure: the only internet-facing resource is the REST API. It is HTTPS-only (TLS 1.2+), its resource
 * policy admits only ElevenLabs' published egress IPs (plus optional operator CIDRs), and every request must
 * carry the token stored in Secrets Manager, or for the post-call webhook, ElevenLabs' HMAC signature. Buckets, table, knowledge base and functions stay private; the
 * contact strategy function has no route and is invoked only with IAM credentials.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack, Tags, type StackProps } from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ses from "aws-cdk-lib/aws-ses";
import type { Construct } from "constructs";
import type { EnvironmentConfig } from "../config/environments.js";
import { PlaybookKnowledgeBase } from "../constructs/playbook-knowledge-base.js";
import { SecureBucket } from "../constructs/secure-bucket.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(here, "..", "..", "..", "src");

export const CUSTOMER_FAQ_PREFIX = "customer-faq/";
export const INTERNAL_PLAYBOOKS_PREFIX = "internal-playbooks/";
/** Enhanced API Gateway TLS policy: TLS 1.2 minimum with forward-secret, post-quantum-hybrid ciphers. */
export const API_TLS_POLICY = "SecurityPolicy_TLS13_1_2_PFS_PQ_2025_09";
/** Display name on the arrangement emails. */
export const AGENCY_EMAIL_NAME = "Vela Recovery";

export interface CollectionsBackendStackProps extends StackProps {
  config: EnvironmentConfig;
}

export class CollectionsBackendStack extends Stack {
  constructor(scope: Construct, id: string, props: CollectionsBackendStackProps) {
    super(scope, id, props);
    const { config } = props;
    const retention = logs.RetentionDays.ONE_MONTH;

    // ---------- Storage ----------
    const accessLogs = new SecureBucket(this, "AccessLogs", {
      versioned: false,
      encryption: s3.BucketEncryption.S3_MANAGED,
      expireObjectsAfterDays: 90,
    }).bucket;
    const knowledge = new SecureBucket(this, "Knowledge", {
      accessLogsBucket: accessLogs,
      versioned: true,
      encryption: s3.BucketEncryption.KMS_MANAGED,
      eventBridgeEnabled: true,
    }).bucket;

    const table = new dynamodb.Table(this, "CallState", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: "expiresAt",
      // Demo data only (fictional customers); removed with the stack.
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const secret = new secretsmanager.Secret(this, "IntegrationSecret", {
      description: "Vela demo: MCP/tool token (generated), optional Stripe and ElevenLabs keys",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({}),
        generateStringKey: "apiToken",
        passwordLength: 64,
        excludePunctuation: true,
      },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const playbooks = new PlaybookKnowledgeBase(this, "Playbooks", {
      sourceBucket: knowledge,
      sourcePrefix: INTERNAL_PLAYBOOKS_PREFIX,
      embeddingModelId: config.embeddingModelId,
      embeddingDimensions: config.embeddingDimensions,
    });
    const knowledgeBaseArn = playbooks.knowledgeBaseArn;

    // ---------- Functions ----------
    const bundling: nodejs.BundlingOptions = {
      format: nodejs.OutputFormat.ESM,
      target: "node24",
      minify: true,
      sourceMap: true,
      sourcesContent: false,
      mainFields: ["module", "main"],
      banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
      externalModules: ["@aws-sdk/*"],
    };
    const fnDefaults = {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      bundling,
      loggingFormat: lambda.LoggingFormat.JSON,
      depsLockFilePath: path.join(SRC, "..", "package-lock.json"),
      projectRoot: path.join(SRC, ".."),
    };

    const apiFn = new nodejs.NodejsFunction(this, "ApiFunction", {
      ...fnDefaults,
      description: "MCP server and payment status for the Vela voice agent",
      entry: path.join(SRC, "handlers", "api.ts"),
      memorySize: 512,
      timeout: Duration.seconds(10),
      logGroup: new logs.LogGroup(this, "ApiFunctionLogs", { retention, removalPolicy: RemovalPolicy.DESTROY }),
      environment: {
        NODE_OPTIONS: "--enable-source-maps",
        TABLE_NAME: table.tableName,
        SECRET_ARN: secret.secretArn,
        KNOWLEDGE_BASE_ID: playbooks.knowledgeBaseId,
        DEMO_PAGE_BASE_URL: config.demoPageBaseUrl,
        // SES sandbox: the verified demo inbox is both the sender and the only recipient.
        EMAIL_FROM: `${AGENCY_EMAIL_NAME} <${config.demoEmail}>`,
        EMAIL_REDIRECT_TO: config.demoEmail,
      },
    });
    // Query reads the CRM call log (CRM#<account>), written by the post-call webhook.
    apiFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query"], resources: [table.tableArn] }),
    );
    apiFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["bedrock:Retrieve"], resources: [knowledgeBaseArn] }));
    // SES sandbox: the demo inbox is the only sender and recipient. Creating the identity makes SES email a
    // verification link; until it is clicked, sends fail and the agent says the email could not be sent.
    new ses.EmailIdentity(this, "DemoInbox", { identity: ses.Identity.email(config.demoEmail) });
    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendEmail"],
        resources: [Stack.of(this).formatArn({ service: "ses", resource: "identity", resourceName: config.demoEmail })],
      }),
    );
    secret.grantRead(apiFn);

    const syncFn = new nodejs.NodejsFunction(this, "KnowledgeSyncFunction", {
      ...fnDefaults,
      description: "Syncs S3 knowledge documents to ElevenLabs and Bedrock",
      entry: path.join(SRC, "handlers", "kb-sync.ts"),
      memorySize: 256,
      timeout: Duration.seconds(60),
      logGroup: new logs.LogGroup(this, "KnowledgeSyncLogs", { retention, removalPolicy: RemovalPolicy.DESTROY }),
      environment: {
        NODE_OPTIONS: "--enable-source-maps",
        TABLE_NAME: table.tableName,
        SECRET_ARN: secret.secretArn,
        KNOWLEDGE_BUCKET: knowledge.bucketName,
        KNOWLEDGE_BASE_ID: playbooks.knowledgeBaseId,
        DATA_SOURCE_ID: playbooks.dataSourceId,
      },
    });
    syncFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"], resources: [table.tableArn] }),
    );
    syncFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [knowledge.arnForObjects(`${CUSTOMER_FAQ_PREFIX}*`)] }));
    syncFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["bedrock:StartIngestionJob"], resources: [knowledgeBaseArn] }));
    secret.grantRead(syncFn);

    // Contact strategy: the prioritized call queue for the collector console. No HTTP route and no extra
    // permissions; the console invokes it with the operator's IAM credentials (lambda:InvokeFunction).
    const contactStrategyFn = new nodejs.NodejsFunction(this, "ContactStrategyFunction", {
      ...fnDefaults,
      description: "Vela contact strategy: prioritized call queue with legal contact checks",
      entry: path.join(SRC, "handlers", "contact-strategy.ts"),
      memorySize: 256,
      timeout: Duration.seconds(10),
      logGroup: new logs.LogGroup(this, "ContactStrategyLogs", { retention, removalPolicy: RemovalPolicy.DESTROY }),
      environment: { NODE_OPTIONS: "--enable-source-maps", TABLE_NAME: table.tableName },
    });
    // Read-only: the CRM call log, so a call that ended in a plan or a dispute changes the ranking.
    contactStrategyFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["dynamodb:Query"], resources: [table.tableArn] }));

    // S3 -> EventBridge -> Lambda. EventBridge retries failed deliveries (e.g. a Bedrock ingestion job
    // already running) and avoids the notification custom resource and its wildcard IAM policy.
    new events.Rule(this, "KnowledgeChanged", {
      description: "Knowledge document created or deleted in S3",
      eventPattern: {
        source: ["aws.s3"],
        detailType: ["Object Created", "Object Deleted"],
        detail: {
          bucket: { name: [knowledge.bucketName] },
          object: { key: [{ prefix: CUSTOMER_FAQ_PREFIX }, { prefix: INTERNAL_PLAYBOOKS_PREFIX }] },
        },
      },
      targets: [new targets.LambdaFunction(syncFn, { retryAttempts: 4, maxEventAge: Duration.hours(1) })],
    });

    // ---------- API (the only internet-facing resource) ----------
    const allowedCidrs = [...config.elevenLabsEgressCidrs, ...config.operatorCidrs];
    const accessLogGroup = new logs.LogGroup(this, "ApiAccessLogs", { retention, removalPolicy: RemovalPolicy.DESTROY });
    const api = new apigw.RestApi(this, "Api", {
      restApiName: "vela-collections-agent",
      description: "MCP server and tools for the Vela Recovery ElevenLabs agent",
      endpointConfiguration: { types: [apigw.EndpointType.REGIONAL] },
      cloudWatchRole: true,
      policy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            principals: [new iam.AnyPrincipal()],
            actions: ["execute-api:Invoke"],
            resources: [
              "execute-api:/*/POST/mcp",
              "execute-api:/*/GET/payments/checkout/sessions/*",
              "execute-api:/*/POST/webhooks/elevenlabs",
            ],
            conditions: { IpAddress: { "aws:SourceIp": allowedCidrs } },
          }),
        ],
      }),
      deployOptions: {
        stageName: "v1",
        accessLogDestination: new apigw.LogGroupLogDestination(accessLogGroup),
        accessLogFormat: apigw.AccessLogFormat.jsonWithStandardFields(),
        loggingLevel: apigw.MethodLoggingLevel.OFF,
        dataTraceEnabled: false,
        metricsEnabled: true,
        throttlingRateLimit: 10,
        throttlingBurstLimit: 20,
      },
    });
    const cfnApi = api.node.defaultChild as apigw.CfnRestApi;
    cfnApi.securityPolicy = API_TLS_POLICY;
    cfnApi.endpointAccessMode = "STRICT";

    const integration = new apigw.LambdaIntegration(apiFn, { proxy: true });
    api.root.addResource("mcp").addMethod("POST", integration);
    api.root
      .addResource("payments")
      .addResource("checkout")
      .addResource("sessions")
      .addResource("{sessionId}")
      .addMethod("GET", integration);
    // ElevenLabs post-call webhook: authenticated by its HMAC signature, from the same egress IPs.
    api.root.addResource("webhooks").addResource("elevenlabs").addMethod("POST", integration);

    Tags.of(this).add("project", "vela-collections-demo");
    Tags.of(this).add("stage", config.stage);

    new CfnOutput(this, "McpUrl", { value: `${api.url}mcp` });
    new CfnOutput(this, "PaymentsStatusBaseUrl", { value: `${api.url}payments/checkout/sessions` });
    new CfnOutput(this, "TableName", { value: table.tableName });
    new CfnOutput(this, "SecretArn", { value: secret.secretArn });
    new CfnOutput(this, "KnowledgeBucketName", { value: knowledge.bucketName });
    new CfnOutput(this, "KnowledgeBaseId", { value: playbooks.knowledgeBaseId });
    new CfnOutput(this, "DataSourceId", { value: playbooks.dataSourceId });
    new CfnOutput(this, "ContactStrategyFunctionName", { value: contactStrategyFn.functionName });
    new CfnOutput(this, "PostCallWebhookUrl", { value: `${api.url}webhooks/elevenlabs` });
  }
}
