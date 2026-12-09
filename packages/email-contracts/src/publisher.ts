import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { IEmailEventBody } from "./index";

export interface EmailPublisher {
  publish(event: IEmailEventBody): Promise<void>;
}

type SqsSender = Pick<SQSClient, "send">;

const publisherCache = new Map<string, EmailPublisher>();

/**
 * Producers publish complete typed email events. They never call a mail
 * provider and never need provider credentials.
 */
export function createSqsEmailPublisher(
  queueUrl: string,
  client: SqsSender = new SQSClient({}),
): EmailPublisher {
  return {
    async publish(event) {
      await client.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify(event),
        }),
      );
    },
  };
}

function missingQueuePublisher(): EmailPublisher {
  return {
    async publish() {
      const error = Object.assign(
        new Error("EMAIL_QUEUE_URL is not configured. Email events cannot be published."),
        { code: "EMAIL_QUEUE_NOT_CONFIGURED" },
      );
      throw error;
    },
  };
}

/** Cached default publisher. Pass a string; no config-package dependency here. */
export function getEmailPublisher(queueUrl: string | undefined): EmailPublisher {
  if (!queueUrl) return missingQueuePublisher();

  const existing = publisherCache.get(queueUrl);
  if (existing) return existing;

  const publisher = createSqsEmailPublisher(queueUrl);
  publisherCache.set(queueUrl, publisher);
  return publisher;
}

/** Test-only helper: avoids leaking cached clients across suites. */
export function resetEmailPublisherCacheForTests(): void {
  publisherCache.clear();
}
