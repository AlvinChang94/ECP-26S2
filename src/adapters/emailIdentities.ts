import { GetEmailIdentityCommand, SESv2Client } from "@aws-sdk/client-sesv2";

/**
 * verified: SES may use it. pending: the verification email was sent and nobody has clicked it yet.
 * failed: the link expired or verification failed (ask again). not_requested: SES has never heard of it.
 * not_checked: this computer does not send email (NOTIFIER=outbox), so nothing is checked.
 */
export type IdentityStatus = "verified" | "pending" | "failed" | "not_requested" | "not_checked";

export interface EmailIdentities {
  /** "ses" when emails really go out; "none" on a laptop, where messages only reach the Outbox. */
  readonly kind: "ses" | "none";
  status(address: string): Promise<IdentityStatus>;
}

/** The SES calls this class needs, so a test can pass a fake instead of a real client. */
export type SesIdentityClient = Pick<SESv2Client, "send">;

export class SesEmailIdentities implements EmailIdentities {
  readonly kind = "ses" as const;
  private readonly client: SesIdentityClient;

  constructor(region: string, client?: SesIdentityClient) {
    this.client = client ?? new SESv2Client({ region });
  }

  async status(address: string): Promise<IdentityStatus> {
    try {
      const identity = await this.client.send(new GetEmailIdentityCommand({ EmailIdentity: address }));
      if (identity.VerifiedForSendingStatus) return "verified";
      if (identity.VerificationStatus === "FAILED" || identity.VerificationStatus === "TEMPORARY_FAILURE") return "failed";
      return "pending";
    } catch (error) {
      if (error instanceof Error && error.name === "NotFoundException") return "not_requested";
      throw error;
    }
  }
}

/** On a laptop (NOTIFIER=outbox) nothing is emailed, so there is nothing to verify. */
export class NoEmailIdentities implements EmailIdentities {
  readonly kind = "none" as const;

  async status(): Promise<IdentityStatus> {
    return "not_checked";
  }
}
