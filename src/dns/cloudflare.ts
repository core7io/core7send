/** A small Cloudflare DNS client for the operator CLI. It only reads and creates records. */

import { readBytes } from "../http/body.ts";
import type { DnsRecord, PlannedRecord } from "./plan.ts";

const API = "https://api.cloudflare.com/client/v4";

export interface Zone {
  id: string;
  name: string;
}

interface Envelope<T> {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result: T;
}

export class CloudflareDns {
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(token: string, fetchImpl?: typeof fetch) {
    this.token = token;
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(15_000),
      redirect: "manual",
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await this.fetchImpl(`${API}${path}`, init);
    const envelope = JSON.parse(
      new TextDecoder().decode(await readBytes(response, 1024 * 1024)),
    ) as Envelope<T>;
    if (!response.ok || !envelope.success) {
      throw new Error(`Cloudflare API request failed (${response.status})`);
    }
    return envelope.result;
  }

  async verifyToken(): Promise<{ status: string }> {
    return this.request("GET", "/user/tokens/verify");
  }

  async getZone(id: string): Promise<Zone> {
    const zone = await this.request<Zone>("GET", `/zones/${encodeURIComponent(id)}`);
    if (zone.id !== id || !zone.name) throw new Error("Unexpected zone response");
    return { id: zone.id, name: zone.name.toLowerCase() };
  }

  /** Finds the zone for a domain by walking up its labels. */
  async findZone(domain: string): Promise<Zone | null> {
    const labels = domain.toLowerCase().split(".");
    for (let i = 0; i <= labels.length - 2; i++) {
      const candidate = labels.slice(i).join(".");
      const zones = await this.request<Zone[]>(
        "GET",
        `/zones?name=${encodeURIComponent(candidate)}`,
      );
      const zone = zones.find((z) => z.name === candidate);
      if (zone) return { id: zone.id, name: zone.name };
    }
    return null;
  }

  async listRecords(zoneId: string, name: string): Promise<DnsRecord[]> {
    const records: Array<DnsRecord & { priority?: number }> = [];
    for (let page = 1; ; page++) {
      if (page > 10) throw new Error("DNS record listing exceeded its safe bound");
      const batch = await this.request<DnsRecord[]>(
        "GET",
        `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}&per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch)) throw new Error("Unexpected DNS response");
      records.push(...batch);
      if (batch.length < 100) break;
    }
    return records.map((r) => ({
      type: r.type,
      name: r.name,
      content: r.content,
      ...(r.priority !== undefined ? { priority: r.priority } : {}),
    }));
  }

  async createRecord(zoneId: string, record: PlannedRecord, comment: string): Promise<void> {
    await this.request("POST", `/zones/${zoneId}/dns_records`, {
      type: record.type,
      name: record.name,
      content: record.type === "TXT" ? `"${record.content}"` : record.content,
      ttl: 1,
      ...(record.type === "CNAME" ? { proxied: false } : {}),
      ...(record.priority !== undefined ? { priority: record.priority } : {}),
      comment: comment.slice(0, 100),
    });
  }
}
