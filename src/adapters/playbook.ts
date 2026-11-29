import { BedrockAgentRuntimeClient, RetrieveCommand } from "@aws-sdk/client-bedrock-agent-runtime";
import type { CreditorId } from "../domain/portfolio.js";

export interface PlaybookPassage {
  text: string;
  source?: string;
  score?: number;
}

/** Search over the agency's internal playbooks (confidential, per creditor). */
export interface PlaybookSearch {
  search(question: string, creditorId: CreditorId): Promise<PlaybookPassage[]>;
}

/**
 * Amazon Bedrock Knowledge Bases, retrieval only (Retrieve, not RetrieveAndGenerate): the agent's own
 * LLM writes the answer. Results are filtered by the creditor metadata attached to each document.
 */
export class BedrockPlaybookSearch implements PlaybookSearch {
  private readonly client: BedrockAgentRuntimeClient;

  constructor(
    private readonly knowledgeBaseId: string,
    client?: BedrockAgentRuntimeClient,
  ) {
    this.client = client ?? new BedrockAgentRuntimeClient({});
  }

  async search(question: string, creditorId: CreditorId): Promise<PlaybookPassage[]> {
    const response = await this.client.send(
      new RetrieveCommand({
        knowledgeBaseId: this.knowledgeBaseId,
        retrievalQuery: { text: question },
        retrievalConfiguration: {
          vectorSearchConfiguration: {
            numberOfResults: 2,
            filter: { equals: { key: "creditor", value: creditorId } },
          },
        },
      }),
    );
    return (response.retrievalResults ?? [])
      .map((result) => ({
        text: result.content?.text ?? "",
        source: result.location?.s3Location?.uri?.split("/").pop(),
        score: result.score,
      }))
      .filter((passage) => passage.text.trim() !== "");
  }
}
