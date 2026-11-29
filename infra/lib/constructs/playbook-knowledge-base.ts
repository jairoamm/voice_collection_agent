/** Amazon Bedrock Knowledge Base over the internal playbooks, stored in S3 Vectors (pay per use). */
import { Stack } from "aws-cdk-lib";
import * as bedrock from "aws-cdk-lib/aws-bedrock";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as s3 from "aws-cdk-lib/aws-s3";
import * as s3vectors from "aws-cdk-lib/aws-s3vectors";
import { Construct } from "constructs";

export interface PlaybookKnowledgeBaseProps {
  sourceBucket: s3.IBucket;
  /** Only objects under this prefix are indexed. */
  sourcePrefix: string;
  embeddingModelId: string;
  embeddingDimensions: number;
}

export class PlaybookKnowledgeBase extends Construct {
  readonly knowledgeBaseId: string;
  readonly knowledgeBaseArn: string;
  readonly dataSourceId: string;

  constructor(scope: Construct, id: string, props: PlaybookKnowledgeBaseProps) {
    super(scope, id);
    const { account, region, partition } = Stack.of(this);
    const embeddingModelArn = `arn:${partition}:bedrock:${region}::foundation-model/${props.embeddingModelId}`;

    const vectorBucket = new s3vectors.CfnVectorBucket(this, "VectorBucket", {
      // S3 Vectors always encrypts at rest; SSE-S3 avoids a customer managed KMS key for this demo.
      encryptionConfiguration: { sseType: "AES256" },
    });
    const index = new s3vectors.CfnIndex(this, "VectorIndex", {
      vectorBucketArn: vectorBucket.attrVectorBucketArn,
      dataType: "float32",
      dimension: props.embeddingDimensions,
      distanceMetric: "cosine",
      // Bedrock stores chunk text and metadata in these keys; they exceed filterable metadata limits.
      metadataConfiguration: { nonFilterableMetadataKeys: ["AMAZON_BEDROCK_TEXT", "AMAZON_BEDROCK_METADATA"] },
    });

    const role = new iam.Role(this, "Role", {
      description: "Lets Bedrock read internal playbooks, embed them and write vectors",
      assumedBy: new iam.ServicePrincipal("bedrock.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": account },
          ArnLike: { "aws:SourceArn": `arn:${partition}:bedrock:${region}:${account}:knowledge-base/*` },
        },
      }),
    });
    role.addToPolicy(new iam.PolicyStatement({ actions: ["bedrock:InvokeModel"], resources: [embeddingModelArn] }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [props.sourceBucket.arnForObjects(`${props.sourcePrefix}*`)] }));
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [props.sourceBucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": [`${props.sourcePrefix}*`] } },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3vectors:PutVectors", "s3vectors:GetVectors", "s3vectors:DeleteVectors", "s3vectors:QueryVectors", "s3vectors:GetIndex"],
        resources: [index.attrIndexArn],
      }),
    );

    const knowledgeBase = new bedrock.CfnKnowledgeBase(this, "KnowledgeBase", {
      name: "vela-internal-playbooks",
      description: "Confidential per-creditor playbooks for Vela Recovery agents",
      roleArn: role.roleArn,
      knowledgeBaseConfiguration: {
        type: "VECTOR",
        vectorKnowledgeBaseConfiguration: {
          embeddingModelArn,
          embeddingModelConfiguration: { bedrockEmbeddingModelConfiguration: { dimensions: props.embeddingDimensions } },
        },
      },
      storageConfiguration: { type: "S3_VECTORS", s3VectorsConfiguration: { indexArn: index.attrIndexArn } },
    });
    knowledgeBase.node.addDependency(role);

    const dataSource = new bedrock.CfnDataSource(this, "PlaybooksSource", {
      knowledgeBaseId: knowledgeBase.attrKnowledgeBaseId,
      name: "internal-playbooks",
      dataDeletionPolicy: "DELETE",
      dataSourceConfiguration: {
        type: "S3",
        s3Configuration: { bucketArn: props.sourceBucket.bucketArn, inclusionPrefixes: [props.sourcePrefix] },
      },
      vectorIngestionConfiguration: {
        chunkingConfiguration: {
          chunkingStrategy: "FIXED_SIZE",
          fixedSizeChunkingConfiguration: { maxTokens: 300, overlapPercentage: 15 },
        },
      },
    });

    this.knowledgeBaseId = knowledgeBase.attrKnowledgeBaseId;
    this.knowledgeBaseArn = knowledgeBase.attrKnowledgeBaseArn;
    this.dataSourceId = dataSource.attrDataSourceId;
  }
}
