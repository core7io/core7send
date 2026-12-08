/** Just enough of the SQS JSON protocol to drain the EventBridge dead-letter queue. */
import { AwsClient } from "aws4fetch";
import type { AwsCredentials } from "./ses.ts";

export interface SqsMessage {
  MessageId: string;
  ReceiptHandle: string;
  Body: string;
}

export class SqsClient {
  private readonly aws: AwsClient;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AwsCredentials & { region: string; fetch?: typeof fetch }) {
    this.aws = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
      service: "sqs",
      region: options.region,
      retries: 0,
    });
    this.endpoint = `https://sqs.${options.region}.amazonaws.com/`;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  private async call(target: string, body: unknown): Promise<Record<string, unknown>> {
    const signed = await this.aws.sign(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": `AmazonSQS.${target}`,
      },
      body: JSON.stringify(body),
    });
    const response = await this.fetchImpl(signed, { signal: AbortSignal.timeout(10_000) });
    const text = await response.text();
    if (!response.ok) throw new Error(`SQS ${target} failed with HTTP ${response.status}`);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  async receive(queueUrl: string, max = 10): Promise<SqsMessage[]> {
    const result = await this.call("ReceiveMessage", {
      QueueUrl: queueUrl,
      MaxNumberOfMessages: max,
      WaitTimeSeconds: 0,
      VisibilityTimeout: 60,
    });
    return Array.isArray(result.Messages) ? (result.Messages as SqsMessage[]) : [];
  }

  async delete(queueUrl: string, receiptHandle: string): Promise<void> {
    await this.call("DeleteMessage", { QueueUrl: queueUrl, ReceiptHandle: receiptHandle });
  }
}
