import type { CallRecord } from "../domain/call-log.js";
import type { CallSession, PaymentStatus } from "../domain/session.js";

/** Simulated checkout session, shaped like the Stripe fields the agent reads. */
export interface MockPaymentSession {
  sessionId: string;
  conversationId: string;
  accountId: string;
  amountCents: number;
  description: string;
  status: PaymentStatus;
  createdAt: string;
  /** When the link stops working. Not `expiresAt`: that name is the table's TTL attribute. */
  linkExpiresAt: string;
  paidAt?: string;
}

/** Which ElevenLabs knowledge base document mirrors which S3 object. */
export interface KbDocumentMapping {
  s3Key: string;
  documentId: string;
  sourceVersion: string;
  updatedAt: string;
}

/** The CRM's call log, read by the CRM adapter and written by the post-call webhook. */
export interface CallLog {
  listCallRecords(accountId: string): Promise<CallRecord[]>;
  /** Saves a record once per conversation. Returns false if this conversation was already recorded. */
  saveCallRecord(record: CallRecord): Promise<boolean>;
}

/** Persistence port. DynamoStore runs in AWS; MemoryStore backs the unit tests. */
export interface Store extends CallLog {
  getSession(conversationId: string): Promise<CallSession | undefined>;
  saveSession(session: CallSession): Promise<void>;
  getMockPayment(sessionId: string): Promise<MockPaymentSession | undefined>;
  saveMockPayment(record: MockPaymentSession): Promise<void>;
  getKbMapping(s3Key: string): Promise<KbDocumentMapping | undefined>;
  saveKbMapping(mapping: KbDocumentMapping): Promise<void>;
  deleteKbMapping(s3Key: string): Promise<void>;
}
