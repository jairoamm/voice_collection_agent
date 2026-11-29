import { SendEmailCommand, type SESv2Client } from "@aws-sdk/client-sesv2";

/** Email port. Amazon SES in AWS; an in-memory sender in the unit tests. */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<{ deliveredTo: string }>;
}

/**
 * Amazon SES. With `redirectAllTo` (the demo), every message goes to one verified inbox whatever the
 * customer's address, which is also all the SES sandbox allows.
 */
export class SesEmailSender implements EmailSender {
  constructor(
    private readonly client: SESv2Client,
    private readonly from: string,
    private readonly redirectAllTo?: string,
  ) {}

  async send(message: EmailMessage): Promise<{ deliveredTo: string }> {
    const deliveredTo = this.redirectAllTo ?? message.to;
    const note = this.redirectAllTo ? `Demo: addressed to ${message.to}, delivered to the demo inbox.` : "";
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: [deliveredTo] },
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: "UTF-8" },
            Body: {
              Text: { Data: note ? `${message.text}\n\n${note}` : message.text, Charset: "UTF-8" },
              Html: { Data: note ? `${message.html}<p style="color:#888;font-size:12px">${note}</p>` : message.html, Charset: "UTF-8" },
            },
          },
        },
      }),
    );
    return { deliveredTo };
  }
}

export class MemoryEmailSender implements EmailSender {
  readonly sent: EmailMessage[] = [];

  async send(message: EmailMessage): Promise<{ deliveredTo: string }> {
    this.sent.push(message);
    return { deliveredTo: message.to };
  }
}
