import { describe, expect, it } from "vitest";
import type { ElevenLabsKnowledgeBase, KnowledgeBaseFile } from "../adapters/elevenlabs-kb.js";
import { MemoryStore } from "../store/memory-store.js";
import { applyChange, changeFromEvent, type SyncDeps } from "./sync.js";

class FakeKnowledgeBase implements ElevenLabsKnowledgeBase {
  readonly calls: string[] = [];
  async createFile(file: KnowledgeBaseFile, folderId: string): Promise<string> {
    this.calls.push(`create:${file.fileName}:${folderId}`);
    return "doc_1";
  }
  async replaceFile(documentId: string, file: KnowledgeBaseFile): Promise<void> {
    this.calls.push(`replace:${documentId}:${file.fileName}`);
  }
  async deleteDocument(documentId: string): Promise<void> {
    this.calls.push(`delete:${documentId}`);
  }
}

function setup(configured = true): { deps: SyncDeps; kb: FakeKnowledgeBase; ingestions: () => number } {
  const kb = new FakeKnowledgeBase();
  let ingestions = 0;
  const deps: SyncDeps = {
    store: new MemoryStore(),
    readObject: async (key) => ({ fileName: key.split("/").pop()!, contentType: "text/markdown", bytes: new TextEncoder().encode("# FAQ") }),
    elevenLabs: configured ? { client: kb, folderId: "folder_1" } : undefined,
    startPlaybookIngestion: async () => {
      ingestions += 1;
    },
  };
  return { deps, kb, ingestions: () => ingestions };
}

const KEY = "customer-faq/faq.md";

describe("knowledge sync", () => {
  it("should create the document in the agent's folder the first time an FAQ file appears", async () => {
    const { deps, kb } = setup();
    expect(await applyChange({ key: KEY, removed: false, version: "v1" }, deps)).toBe("created");
    expect(kb.calls).toEqual(["create:faq.md:folder_1"]);
    expect(await deps.store.getKbMapping(KEY)).toMatchObject({ documentId: "doc_1", sourceVersion: "v1" });
  });

  it("should skip duplicate deliveries of the same object version", async () => {
    const { deps, kb } = setup();
    await applyChange({ key: KEY, removed: false, version: "v1" }, deps);
    expect(await applyChange({ key: KEY, removed: false, version: "v1" }, deps)).toBe("skipped");
    expect(kb.calls).toHaveLength(1);
  });

  it("should replace the file in place when a new version is uploaded", async () => {
    const { deps, kb } = setup();
    await applyChange({ key: KEY, removed: false, version: "v1" }, deps);
    expect(await applyChange({ key: KEY, removed: false, version: "v2" }, deps)).toBe("updated");
    expect(kb.calls.at(-1)).toBe("replace:doc_1:faq.md");
  });

  it("should delete the document when the S3 object is removed", async () => {
    const { deps, kb } = setup();
    await applyChange({ key: KEY, removed: false, version: "v1" }, deps);
    expect(await applyChange({ key: KEY, removed: true, version: "v2" }, deps)).toBe("deleted");
    expect(kb.calls.at(-1)).toBe("delete:doc_1");
    expect(await deps.store.getKbMapping(KEY)).toBeUndefined();
  });

  it("should start a Bedrock ingestion for internal playbook changes", async () => {
    const { deps, ingestions } = setup();
    expect(await applyChange({ key: "internal-playbooks/northbank.md", removed: false, version: "v1" }, deps)).toBe("ingestion_started");
    expect(ingestions()).toBe(1);
  });

  it("should skip FAQ files until the ElevenLabs folder is configured", async () => {
    const { deps } = setup(false);
    expect(await applyChange({ key: KEY, removed: false, version: "v1" }, deps)).toBe("skipped");
  });

  it("should decode EventBridge S3 events into changes", () => {
    expect(changeFromEvent("Object Created", { bucket: { name: "b" }, object: { key: "customer-faq/my+faq%282%29.md", "version-id": "v9" } })).toEqual({
      key: "customer-faq/my faq(2).md",
      removed: false,
      version: "v9",
    });
    expect(changeFromEvent("Object Deleted", { bucket: { name: "b" }, object: { key: "customer-faq/a.md", sequencer: "s1" } }).removed).toBe(true);
  });

  it("should ignore unsupported file types", async () => {
    const { deps, kb } = setup();
    expect(await applyChange({ key: "customer-faq/image.png", removed: false, version: "v1" }, deps)).toBe("skipped");
    expect(kb.calls).toHaveLength(0);
  });
});
