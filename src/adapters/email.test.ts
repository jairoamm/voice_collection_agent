import type { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { describe, expect, it } from "vitest";
import { SesEmailSender } from "./email.js";

function fakeClient(): { client: SESv2Client; sent: SendEmailCommand[] } {
  const sent: SendEmailCommand[] = [];
  const client = { send: async (command: SendEmailCommand) => void sent.push(command) } as unknown as SESv2Client;
  return { client, sent };
}

const MESSAGE = { to: "daniel.reyes@example.com", subject: "Your arrangement", text: "Hello", html: "<p>Hello</p>" };

describe("SesEmailSender", () => {
  it("should redirect every message to the demo inbox and say who it was for when a redirect is set", async () => {
    const { client, sent } = fakeClient();
    const result = await new SesEmailSender(client, "Vela Recovery <demo@example.com>", "demo@example.com").send(MESSAGE);
    expect(result).toEqual({ deliveredTo: "demo@example.com" });
    const input = sent[0]!.input;
    expect(input.FromEmailAddress).toBe("Vela Recovery <demo@example.com>");
    expect(input.Destination?.ToAddresses).toEqual(["demo@example.com"]);
    expect(input.Content?.Simple?.Body?.Text?.Data).toContain("addressed to daniel.reyes@example.com");
  });

  it("should send to the customer's address unchanged when no redirect is set", async () => {
    const { client, sent } = fakeClient();
    await new SesEmailSender(client, "Vela Recovery <demo@example.com>").send(MESSAGE);
    expect(sent[0]!.input.Destination?.ToAddresses).toEqual(["daniel.reyes@example.com"]);
    expect(sent[0]!.input.Content?.Simple?.Body?.Text?.Data).toBe("Hello");
  });
});
