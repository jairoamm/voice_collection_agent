/** Minimal client for the ElevenLabs knowledge base endpoints used by the S3 sync. */
const API_BASE = "https://api.elevenlabs.io";
const TIMEOUT_MS = 15_000;

export interface KnowledgeBaseFile {
  fileName: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface ElevenLabsKnowledgeBase {
  createFile(file: KnowledgeBaseFile, folderId: string): Promise<string>;
  replaceFile(documentId: string, file: KnowledgeBaseFile): Promise<void>;
  deleteDocument(documentId: string): Promise<void>;
}

export class ElevenLabsApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ElevenLabsApiError";
  }
}

function formData(file: KnowledgeBaseFile, extra: Record<string, string> = {}): FormData {
  const form = new FormData();
  // Copy into a plain ArrayBuffer-backed view: Blob does not accept views over SharedArrayBuffer.
  form.append("file", new Blob([new Uint8Array(file.bytes)], { type: file.contentType }), file.fileName);
  for (const [key, value] of Object.entries(extra)) form.append(key, value);
  return form;
}

export class ElevenLabsKnowledgeBaseClient implements ElevenLabsKnowledgeBase {
  constructor(private readonly apiKey: string) {}

  private async request(path: string, init: RequestInit): Promise<unknown> {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { "xi-api-key": this.apiKey, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throw new ElevenLabsApiError(response.status, `ElevenLabs ${init.method} ${path} failed: HTTP ${response.status} ${text.slice(0, 300)}`);
    return text ? (JSON.parse(text) as unknown) : undefined;
  }

  async createFile(file: KnowledgeBaseFile, folderId: string): Promise<string> {
    const body = await this.request("/v1/convai/knowledge-base/file", {
      method: "POST",
      body: formData(file, { name: file.fileName, parent_folder_id: folderId }),
    });
    const id = (body as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string") throw new Error("ElevenLabs did not return a document id");
    return id;
  }

  async replaceFile(documentId: string, file: KnowledgeBaseFile): Promise<void> {
    await this.request(`/v1/convai/knowledge-base/${encodeURIComponent(documentId)}/update-file`, {
      method: "PATCH",
      body: formData(file),
    });
  }

  async deleteDocument(documentId: string): Promise<void> {
    try {
      await this.request(`/v1/convai/knowledge-base/${encodeURIComponent(documentId)}?force=true`, { method: "DELETE" });
    } catch (error) {
      if (error instanceof ElevenLabsApiError && error.status === 404) return; // Already gone.
      throw error;
    }
  }
}
