import type { CallRecord } from "../domain/call-log.js";
import type { CallSession } from "../domain/session.js";
import type { KbDocumentMapping, MockPaymentSession, Store } from "./store.js";

/** In-memory store for tests. Values are cloned so callers cannot mutate stored state by accident. */
export class MemoryStore implements Store {
  private readonly sessions = new Map<string, CallSession>();
  private readonly payments = new Map<string, MockPaymentSession>();
  private readonly kb = new Map<string, KbDocumentMapping>();
  private readonly calls = new Map<string, CallRecord>();

  async getSession(conversationId: string): Promise<CallSession | undefined> {
    return structuredClone(this.sessions.get(conversationId));
  }

  async saveSession(session: CallSession): Promise<void> {
    this.sessions.set(session.conversationId, structuredClone(session));
  }

  async getMockPayment(sessionId: string): Promise<MockPaymentSession | undefined> {
    return structuredClone(this.payments.get(sessionId));
  }

  async saveMockPayment(record: MockPaymentSession): Promise<void> {
    this.payments.set(record.sessionId, structuredClone(record));
  }

  async getKbMapping(s3Key: string): Promise<KbDocumentMapping | undefined> {
    return structuredClone(this.kb.get(s3Key));
  }

  async saveKbMapping(mapping: KbDocumentMapping): Promise<void> {
    this.kb.set(mapping.s3Key, structuredClone(mapping));
  }

  async deleteKbMapping(s3Key: string): Promise<void> {
    this.kb.delete(s3Key);
  }

  async listCallRecords(accountId: string): Promise<CallRecord[]> {
    return [...this.calls.values()].filter((r) => r.accountId === accountId).map((r) => structuredClone(r));
  }

  async saveCallRecord(record: CallRecord): Promise<boolean> {
    if (this.calls.has(record.conversationId)) return false;
    this.calls.set(record.conversationId, structuredClone(record));
    return true;
  }
}
