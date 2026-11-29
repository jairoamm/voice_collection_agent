/** Private S3 bucket with the baseline controls: no public access, encryption, TLS-only, access logs. */
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

export interface SecureBucketProps {
  /** Target for server access logs. Omit only for the log bucket itself. */
  accessLogsBucket?: s3.IBucket;
  versioned: boolean;
  /**
   * S3 server access logs can only be delivered to SSE-S3 buckets, so the log bucket uses S3_MANAGED;
   * every other bucket uses the AWS managed KMS key (aws/s3).
   */
  encryption: s3.BucketEncryption.KMS_MANAGED | s3.BucketEncryption.S3_MANAGED;
  expireObjectsAfterDays?: number;
  /** Publish object events to EventBridge (used to sync knowledge documents). */
  eventBridgeEnabled?: boolean;
}

export class SecureBucket extends Construct {
  readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: SecureBucketProps) {
    super(scope, id);
    this.bucket = new s3.Bucket(this, "Bucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: props.encryption,
      bucketKeyEnabled: props.encryption === s3.BucketEncryption.KMS_MANAGED,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      versioned: props.versioned,
      serverAccessLogsBucket: props.accessLogsBucket,
      serverAccessLogsPrefix: props.accessLogsBucket ? `${id}/` : undefined,
      lifecycleRules: [
        {
          abortIncompleteMultipartUploadAfter: Duration.days(7),
          ...(props.versioned ? { noncurrentVersionExpiration: Duration.days(90) } : {}),
          ...(props.expireObjectsAfterDays ? { expiration: Duration.days(props.expireObjectsAfterDays) } : {}),
        },
      ],
      // Demo stack: buckets hold sample documents and logs only, so they are removed with the stack.
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    if (props.eventBridgeEnabled) {
      // Set natively on the bucket instead of through CDK's notifications custom resource (one Lambda less).
      (this.bucket.node.defaultChild as s3.CfnBucket).notificationConfiguration = {
        eventBridgeConfiguration: { eventBridgeEnabled: true },
      };
    }
  }
}
