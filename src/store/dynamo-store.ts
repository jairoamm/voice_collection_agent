import { ConditionalCheckFailedException, DynamoDBClient, type DynamoDBClientConfig } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { CallRecord } from "../domain/call-log.js";
import type { CallSession } from "../domain/session.js";
import type { KbDocumentMapping, MockPaymentSession, Store } from "./store.js";

const RETENTION_SECONDS = 30 * 24 * 60 * 60;
const KEY_ATTRIBUTES = ["pk", "sk", "expiresAt"] as const;

type Item = Record<string, unknown>;

function stripKeys<T>(item: Item | undefined): T | undefined {
  if (!item) return undefined;
  const copy: Item = { ...item };
  for (const key of KEY_ATTRIBUTES) delete copy[key];
  return copy as T;
}

/**
 * Single-table layout:
 *   SESSION#<conversationId> / STATE                       call state: verification, arrangement, payment
 *   PAYMENT#<sessionId> / STATE                            simulated checkout session
 *   KBDOC#<s3Key> / STATE                                  S3 object -> ElevenLabs KB document (no expiry)
 *   CRM#<accountId> / CALL#<startedAt>#<conversationId>    CRM call log, written after each call
 * Call data expires after 30 days through the table's TTL attribute.
 */
export class DynamoStore implements Store {
  private readonly doc: DynamoDBDocumentClient;

  constructor(
    private readonly tableName: string,
    clientConfig: DynamoDBClientConfig = {},
  ) {
    this.doc = DynamoDBDocumentClient.from(new DynamoDBClient(clientConfig), {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  private async get<T>(pk: string): Promise<T | undefined> {
    const result = await this.doc.send(new GetCommand({ TableName: this.tableName, Key: { pk, sk: "STATE" } }));
    return stripKeys<T>(result.Item);
  }

  private async put(pk: string, value: object, expires: boolean): Promise<void> {
    const ttl = expires ? { expiresAt: Math.floor(Date.now() / 1000) + RETENTION_SECONDS } : {};
    await this.doc.send(new PutCommand({ TableName: this.tableName, Item: { ...value, pk, sk: "STATE", ...ttl } }));
  }

  getSession(conversationId: string): Promise<CallSession | undefined> {
    return this.get<CallSession>(`SESSION#${conversationId}`);
  }

  saveSession(session: CallSession): Promise<void> {
    return this.put(`SESSION#${session.conversationId}`, session, true);
  }

  getMockPayment(sessionId: string): Promise<MockPaymentSession | undefined> {
    return this.get<MockPaymentSession>(`PAYMENT#${sessionId}`);
  }

  saveMockPayment(record: MockPaymentSession): Promise<void> {
    return this.put(`PAYMENT#${record.sessionId}`, record, true);
  }

  getKbMapping(s3Key: string): Promise<KbDocumentMapping | undefined> {
    return this.get<KbDocumentMapping>(`KBDOC#${s3Key}`);
  }

  saveKbMapping(mapping: KbDocumentMapping): Promise<void> {
    return this.put(`KBDOC#${mapping.s3Key}`, mapping, false);
  }

  async deleteKbMapping(s3Key: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.tableName, Key: { pk: `KBDOC#${s3Key}`, sk: "STATE" } }));
  }

  async listCallRecords(accountId: string): Promise<CallRecord[]> {
    const records: CallRecord[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :call)",
          ExpressionAttributeValues: { ":pk": `CRM#${accountId}`, ":call": "CALL#" },
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of page.Items ?? []) records.push(stripKeys<CallRecord>(item)!);
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return records;
  }

  async saveCallRecord(record: CallRecord): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...record,
            pk: `CRM#${record.accountId}`,
            sk: `CALL#${record.startedAt}#${record.conversationId}`,
            expiresAt: Math.floor(Date.now() / 1000) + RETENTION_SECONDS,
          },
          // Webhook retries deliver the same conversation again: record it once.
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }
}
