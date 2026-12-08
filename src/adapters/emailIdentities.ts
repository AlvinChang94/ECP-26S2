// What: checks whether an email address is verified in Amazon SES, and asks SES to send the verification email for a new one.
// Who calls it: the email settings service (src/services/emailSettings.ts), for the IT administrator's Email settings page.
// To extend: SES only sends from verified addresses, and in its sandbox only to verified ones. A custom domain would be one identity for all its addresses.
import { CreateEmailIdentityCommand, GetEmailIdentityCommand, SESv2Client } from "@aws-sdk/client-sesv2";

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
  /** Asks SES to email the verification link. Returns what happened, so the page can say it plainly. */
  requestVerification(address: string): Promise<"sent" | "already_verified" | "already_pending">;
}

/** The SES calls this class needs, so a test can pass a fake instead of a real client. */
export type SesIdentityClient = Pick<SESv2Client, "send">;

export class SesEmailIdentities implements EmailIdentities {
  readonly kind = "ses" as const;
  private readonly client: SesIdentityClient;

  constructor(region: string, client?: SesIdentityClient) {
    // Credentials are never passed in: on AWS the server's IAM role allows exactly these two calls (infra/orderflow.yaml).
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

  async requestVerification(address: string): Promise<"sent" | "already_verified" | "already_pending"> {
    const current = await this.status(address);
    if (current === "verified") return "already_verified";
    // SES has no "send again" for an address it already knows; a pending one must be clicked (or the link has expired: see the docs).
    if (current === "pending") return "already_pending";
    if (current === "failed") {
      throw new Error("SES stopped waiting for this address (its verification link expired). Delete the identity in the Amazon SES console, then ask again here.");
    }
    await this.client.send(new CreateEmailIdentityCommand({ EmailIdentity: address }));
    return "sent";
  }
}

/** On a laptop (NOTIFIER=outbox) nothing is emailed, so there is nothing to verify. */
export class NoEmailIdentities implements EmailIdentities {
  readonly kind = "none" as const;

  async status(): Promise<IdentityStatus> {
    return "not_checked";
  }

  async requestVerification(): Promise<"sent" | "already_verified" | "already_pending"> {
    throw new Error("This computer does not send email (NOTIFIER=outbox), so there is nothing to verify.");
  }
}
