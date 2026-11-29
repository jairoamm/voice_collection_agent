import { randomBytes } from "node:crypto";
import type Stripe from "stripe";
import type { PaymentProviderName } from "../domain/session.js";
import type { Store } from "../store/store.js";

export interface CreatePaymentInput {
  conversationId: string;
  accountId: string;
  amountCents: number;
  description: string;
  /** When the link stops working: end of the due date for scheduled payments, a day for payments due today. */
  expiresAt: Date;
}

export interface PaymentLink {
  provider: PaymentProviderName;
  sessionId: string;
  url: string;
  expiresAt: string;
}

/** Payment port: Stripe Checkout when a test key is configured, otherwise a simulated checkout. */
export interface PaymentProvider {
  readonly name: PaymentProviderName;
  createPayment(input: CreatePaymentInput): Promise<PaymentLink>;
}

/** Stripe Checkout sessions can live at most 24 hours. */
const STRIPE_MAX_TTL_MS = 23 * 60 * 60 * 1000;

/**
 * Simulated checkout. The payment page is served by the local demo server (never by AWS), which marks
 * the session as paid in DynamoDB. The id carries 128 bits of randomness, like a hosted checkout link.
 */
export class MockPaymentProvider implements PaymentProvider {
  readonly name = "mock" as const;

  constructor(
    private readonly store: Store,
    private readonly demoPageBaseUrl: string,
  ) {}

  async createPayment(input: CreatePaymentInput): Promise<PaymentLink> {
    const sessionId = `cs_mock_${randomBytes(16).toString("base64url")}`;
    const now = Date.now();
    const expiresAt = input.expiresAt.toISOString();
    await this.store.saveMockPayment({
      sessionId,
      conversationId: input.conversationId,
      accountId: input.accountId,
      amountCents: input.amountCents,
      description: input.description,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      linkExpiresAt: expiresAt,
    });
    return { provider: "mock", sessionId, url: `${this.demoPageBaseUrl}/pay/${sessionId}`, expiresAt };
  }
}

let cachedStripe: { key: string; client: Stripe } | undefined;

/** Loads the Stripe SDK lazily so cold starts without Stripe configured don't pay for it. */
async function stripeClient(secretKey: string): Promise<Stripe> {
  if (cachedStripe?.key === secretKey) return cachedStripe.client;
  const { default: StripeSdk } = await import("stripe");
  const client = new StripeSdk(secretKey, { timeout: 4_000, maxNetworkRetries: 1 });
  cachedStripe = { key: secretKey, client };
  return client;
}

/** Real third-party integration: Stripe Checkout in test mode. Card data never reaches this system. */
export class StripePaymentProvider implements PaymentProvider {
  readonly name = "stripe" as const;

  constructor(
    private readonly secretKey: string,
    private readonly demoPageBaseUrl: string,
  ) {}

  async createPayment(input: CreatePaymentInput): Promise<PaymentLink> {
    const stripe = await stripeClient(this.secretKey);
    const expiresAtSeconds = Math.floor(Math.min(input.expiresAt.getTime(), Date.now() + STRIPE_MAX_TTL_MS) / 1000);
    const metadata = { conversation_id: input.conversationId, account_id: input.accountId };
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: input.amountCents,
            product_data: { name: "Vela Recovery payment", description: input.description },
          },
        },
      ],
      client_reference_id: input.conversationId,
      metadata,
      payment_intent_data: { metadata },
      success_url: `${this.demoPageBaseUrl}/pay/complete`,
      cancel_url: `${this.demoPageBaseUrl}/pay/complete?cancelled=1`,
      expires_at: expiresAtSeconds,
    });
    if (!session.url) throw new Error(`Stripe returned no URL for checkout session ${session.id}`);
    return {
      provider: "stripe",
      sessionId: session.id,
      url: session.url,
      expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
    };
  }
}
