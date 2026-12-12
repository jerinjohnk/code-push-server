// Outbound webhooks for release events.
//
// - Signed like Standard Webhooks (https://www.standardwebhooks.com): headers webhook-id,
//   webhook-timestamp and webhook-signature ("v1,<base64 HMAC-SHA256 of id.timestamp.body>").
// - Only https targets, and never private, loopback or link-local addresses, checked on every
//   attempt against the address actually connected to (so DNS changes can't get around it).
//   WEBHOOK_ALLOW_HTTP=true and WEBHOOK_ALLOW_PRIVATE_TARGETS=true relax this for internal setups.
// - Delivery runs in the background with retries; it never blocks or fails the API request.
//   Retries are kept in memory, so pending retries are lost if the server restarts.

import * as crypto from "crypto";
import * as dns from "dns";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as storageTypes from "../storage/storage";

export const WEBHOOK_EVENTS: string[] = [
  "release.created",
  "release.promoted",
  "release.rolled_back",
  "release.updated",
  "release.auto_disabled",
  "webhook.test",
];

export const MAX_WEBHOOKS_PER_APP = 20;
const DELIVERY_TIMEOUT_MS = 10000;
// Delay before each attempt: right away, then 30s, 2m, 10m, 30m and 2h.
const RETRY_DELAYS_MS: number[] = [0, 30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000, 2 * 60 * 60 * 1000];

export interface Webhook {
  id: string;
  url: string;
  events: string[]; // event names, or ["*"] for all
  secret: string;
  description?: string;
  createdTime: number;
  createdBy?: string;
}

export interface WebhookEvent {
  type: string;
  appName: string;
  deploymentName?: string;
  release?: any;
  actor?: string;
  details?: any;
}

export interface DeliveryResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
}

function getPartitionKey(appId: string): string {
  return "webhooks:" + appId;
}

function allowHttp(): boolean {
  return process.env.WEBHOOK_ALLOW_HTTP === "true";
}

function allowPrivateTargets(): boolean {
  return process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS === "true";
}

export function generateSecret(): string {
  return "whsec_" + crypto.randomBytes(32).toString("base64");
}

export function sign(secret: string, messageId: string, timestamp: number, body: string): string {
  const key: Buffer = Buffer.from(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret, "base64");
  const signature: string = crypto.createHmac("sha256", key).update(`${messageId}.${timestamp}.${body}`).digest("base64");
  return `v1,${signature}`;
}

function ipv4ToNumber(address: string): number {
  return address.split(".").reduce((value: number, part: string) => value * 256 + parseInt(part, 10), 0);
}

function isInIpv4Range(address: string, base: string, prefixLength: number): boolean {
  const size: number = Math.pow(2, 32 - prefixLength);
  const start: number = Math.floor(ipv4ToNumber(base) / size) * size;
  const value: number = ipv4ToNumber(address);
  return value >= start && value < start + size;
}

/**
 * True for addresses a webhook must not reach: private, loopback, link-local (including cloud
 * metadata endpoints such as 169.254.169.254), carrier-grade NAT, multicast and reserved ranges.
 */
export function isDisallowedAddress(address: string): boolean {
  const version: number = net.isIP(address);
  if (version === 4) {
    const blockedRanges: [string, number][] = [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.0.2.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["198.51.100.0", 24],
      ["203.0.113.0", 24],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ];
    return blockedRanges.some(([base, prefixLength]) => isInIpv4Range(address, base, prefixLength));
  }

  if (version === 6) {
    const bytes: number[] = ipv6ToBytes(address);
    if (!bytes) {
      return true;
    }

    const isZero = (from: number, to: number): boolean => bytes.slice(from, to).every((byte: number) => byte === 0);
    const embeddedIpv4 = (offset: number): string => bytes.slice(offset, offset + 4).join(".");

    // Forms that carry an IPv4 address: judge the IPv4 address.
    if (isZero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
      return isDisallowedAddress(embeddedIpv4(12)); // ::ffff:0:0/96 IPv4-mapped
    }

    if (isZero(0, 12)) {
      return true; // ::/96: unspecified, loopback and the deprecated IPv4-compatible form
    }

    if (bytes[0] === 0x20 && bytes[1] === 0x02) {
      return true; // 2002::/16 6to4, routes to any IPv4 address
    }

    if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
      return true; // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64
    }

    return (
      (bytes[0] & 0xfe) === 0xfc || // fc00::/7 unique local
      (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) || // fe80::/10 link local
      (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) || // fec0::/10 site local (deprecated)
      bytes[0] === 0xff || // ff00::/8 multicast
      (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) || // 2001:db8::/32 documentation
      (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) // 2001::/32 Teredo
    );
  }

  return true;
}

/** The 16 bytes of an IPv6 address in any notation (compressed, dotted IPv4 tail, zone id), or null. */
function ipv6ToBytes(address: string): number[] {
  let text: string = address.toLowerCase().replace(/^\[|\]$/g, "");
  const zoneIndex: number = text.indexOf("%");
  if (zoneIndex !== -1) {
    text = text.slice(0, zoneIndex);
  }

  // A dotted IPv4 tail becomes two hex groups.
  const dottedTail: RegExpMatchArray = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dottedTail) {
    if (net.isIP(dottedTail[2]) !== 4) {
      return null;
    }

    const parts: number[] = dottedTail[2].split(".").map(Number);
    text = dottedTail[1] + ((parts[0] << 8) | parts[1]).toString(16) + ":" + ((parts[2] << 8) | parts[3]).toString(16);
  }

  const halves: string[] = text.split("::");
  if (halves.length > 2) {
    return null;
  }

  const head: string[] = halves[0] ? halves[0].split(":") : [];
  const tail: string[] = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing: number = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return null;
  }

  const groups: string[] = head.concat(new Array(halves.length === 2 ? missing : 0).fill("0"), tail);
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return null;
    }

    const value: number = parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }

  return bytes.length === 16 ? bytes : null;
}

/**
 * Check a webhook URL when it is registered. Returns an error message, or null if it is fine.
 * The address is checked again on every delivery.
 */
export function validateWebhookUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    return "The webhook URL is not a valid URL.";
  }

  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && allowHttp())) {
    return "The webhook URL must use https.";
  }

  if (parsed.username || parsed.password) {
    return "The webhook URL must not contain credentials.";
  }

  if (url.length > 2000) {
    return "The webhook URL is too long.";
  }

  const host: string = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivateTargets() && (host === "localhost" || host.endsWith(".localhost") || (net.isIP(host) && isDisallowedAddress(host)))) {
    return "The webhook URL must not point to a private or local address.";
  }

  return null;
}

export function validateEvents(events: any): string {
  if (!Array.isArray(events) || events.length === 0) {
    return "At least one event must be given.";
  }

  for (const event of events) {
    if (event !== "*" && WEBHOOK_EVENTS.indexOf(event) === -1) {
      return `Unknown event "${event}". Known events: ${WEBHOOK_EVENTS.join(", ")} or "*".`;
    }
  }

  return null;
}

// DNS lookup that refuses disallowed addresses, used for the connection itself.
function safeLookup(hostname: string, options: any, callback: Function): void {
  dns.lookup(hostname, { all: true }, (error: NodeJS.ErrnoException, addresses: dns.LookupAddress[]) => {
    if (error) {
      callback(error);
      return;
    }

    const allowed: dns.LookupAddress[] = allowPrivateTargets()
      ? addresses
      : addresses.filter((entry: dns.LookupAddress) => !isDisallowedAddress(entry.address));
    if (!allowed.length) {
      callback(new Error(`The webhook host "${hostname}" resolves only to private or local addresses.`));
      return;
    }

    if (options && options.all) {
      callback(null, allowed);
    } else {
      callback(null, allowed[0].address, allowed[0].family);
    }
  });
}

/**
 * Send one webhook request. Never follows redirects. Resolves with the outcome, never rejects.
 */
export function deliverOnce(webhook: Webhook, messageId: string, body: string): Promise<DeliveryResult> {
  return new Promise<DeliveryResult>((resolve) => {
    const urlError: string = validateWebhookUrl(webhook.url);
    if (urlError) {
      resolve({ ok: false, error: urlError });
      return;
    }

    const url = new URL(webhook.url);
    const timestamp: number = Math.floor(Date.now() / 1000);
    const transport: any = url.protocol === "https:" ? https : http;
    const host: string = url.hostname.replace(/^\[|\]$/g, "");

    if (net.isIP(host) && !allowPrivateTargets() && isDisallowedAddress(host)) {
      resolve({ ok: false, error: "The webhook URL must not point to a private or local address." });
      return;
    }

    const request: http.ClientRequest = transport.request(
      url,
      {
        method: "POST",
        lookup: safeLookup,
        timeout: DELIVERY_TIMEOUT_MS,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "User-Agent": "code-push-server-webhooks",
          "webhook-id": messageId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": sign(webhook.secret, messageId, timestamp, body),
        },
      },
      (response: http.IncomingMessage) => {
        // Only the status matters: close the connection instead of reading the body, so a
        // receiver that trickles a response can't hold the socket open.
        const statusCode: number = response.statusCode;
        clearTimeout(deadline);
        resolve({ ok: statusCode >= 200 && statusCode < 300, statusCode });
        response.destroy();
      }
    );

    // `timeout` above only covers idle sockets; this bounds the whole request.
    const deadline = setTimeout(() => {
      request.destroy(new Error(`Timed out after ${DELIVERY_TIMEOUT_MS}ms`));
    }, DELIVERY_TIMEOUT_MS);
    if (deadline.unref) {
      deadline.unref();
    }

    request.on("timeout", () => {
      request.destroy(new Error(`Timed out after ${DELIVERY_TIMEOUT_MS}ms`));
    });
    request.on("error", (error: Error) => {
      clearTimeout(deadline);
      resolve({ ok: false, error: error.message });
    });
    request.end(body);
  });
}

function buildBody(messageId: string, event: WebhookEvent): string {
  return JSON.stringify({
    id: messageId,
    type: event.type,
    timestamp: new Date().toISOString(),
    data: {
      app: event.appName,
      deployment: event.deploymentName,
      release: event.release,
      actor: event.actor,
      details: event.details,
    },
  });
}

function deliverWithRetries(webhook: Webhook, messageId: string, body: string, attempt: number = 0): void {
  const timer = setTimeout(() => {
    deliverOnce(webhook, messageId, body).then((result: DeliveryResult) => {
      if (result.ok) {
        return;
      }

      const description: string = result.statusCode ? `HTTP ${result.statusCode}` : result.error;
      // 4xx other than 408/429 means the receiver rejected the request; retrying won't help.
      const isPermanent: boolean =
        !!result.statusCode && result.statusCode >= 400 && result.statusCode < 500 && result.statusCode !== 408 && result.statusCode !== 429;
      if (isPermanent || attempt + 1 >= RETRY_DELAYS_MS.length) {
        console.error(`Webhook ${webhook.id} delivery ${messageId} failed for good (${description}).`);
        return;
      }

      console.warn(`Webhook ${webhook.id} delivery ${messageId} failed (${description}), retrying.`);
      deliverWithRetries(webhook, messageId, body, attempt + 1);
    });
  }, RETRY_DELAYS_MS[attempt]);

  // Pending retries must not keep the process alive on shutdown.
  if (timer.unref) {
    timer.unref();
  }
}

export function listWebhooks(storage: storageTypes.Storage, appId: string): Promise<Webhook[]> {
  return storage
    .listExtensionRecords(getPartitionKey(appId), MAX_WEBHOOKS_PER_APP)
    .then((records: storageTypes.ExtensionRecord[]) => records.map((record) => <Webhook>record.data));
}

export function getWebhook(storage: storageTypes.Storage, appId: string, webhookId: string): Promise<Webhook> {
  return storage
    .getExtensionRecord(getPartitionKey(appId), webhookId)
    .then((record: storageTypes.ExtensionRecord) => (record ? <Webhook>record.data : null));
}

export function addWebhook(storage: storageTypes.Storage, appId: string, webhook: Webhook): Promise<void> {
  return storage.insertExtensionRecord(getPartitionKey(appId), webhook.id, webhook);
}

export function removeWebhook(storage: storageTypes.Storage, appId: string, webhookId: string): Promise<void> {
  return storage.deleteExtensionRecord(getPartitionKey(appId), webhookId);
}

export function newWebhookId(): string {
  return "wh_" + crypto.randomBytes(8).toString("hex");
}

/** Webhook as returned by the API: the secret is only shown when the webhook is created. */
export function toRestWebhook(webhook: Webhook, includeSecret: boolean = false): any {
  const restWebhook: any = {
    id: webhook.id,
    url: webhook.url,
    events: webhook.events,
    description: webhook.description,
    createdTime: webhook.createdTime,
    createdBy: webhook.createdBy,
  };
  if (includeSecret) {
    restWebhook.secret = webhook.secret;
  }

  return restWebhook;
}

/**
 * Send an event to every webhook of the app that subscribes to it. Runs in the background:
 * never rejects, never delays the caller.
 */
export function dispatchEvent(storage: storageTypes.Storage, appId: string, event: WebhookEvent): Promise<void> {
  return listWebhooks(storage, appId)
    .then((webhooks: Webhook[]) => {
      for (const webhook of webhooks) {
        if (!webhook || !webhook.events) {
          continue;
        }

        if (webhook.events.indexOf("*") === -1 && webhook.events.indexOf(event.type) === -1) {
          continue;
        }

        const messageId: string = "msg_" + crypto.randomBytes(12).toString("hex");
        deliverWithRetries(webhook, messageId, buildBody(messageId, event));
      }
    })
    .catch((error: any): void => {
      console.error(`Failed to dispatch webhook event "${event.type}" for app ${appId}:`, error);
    });
}

// Test events per webhook: at most one every TEST_INTERVAL_MS (per server instance).
const TEST_INTERVAL_MS = 5000;
const lastTestTimes: Map<string, number> = new Map<string, number>();

/** Whether a test event may be sent to this webhook now (and records the attempt if so). */
export function takeTestSlot(webhookId: string, now: number = Date.now()): boolean {
  const last: number = lastTestTimes.get(webhookId);
  if (last !== undefined && now - last < TEST_INTERVAL_MS) {
    return false;
  }

  if (lastTestTimes.size > 10000) {
    lastTestTimes.clear();
  }

  lastTestTimes.set(webhookId, now);
  return true;
}

/** Remove every webhook of an app (when the app is deleted or changes owner). */
export function removeAllWebhooks(storage: storageTypes.Storage, appId: string): Promise<void> {
  return listWebhooks(storage, appId).then((webhooks: Webhook[]) =>
    Promise.all(webhooks.map((webhook: Webhook) => removeWebhook(storage, appId, webhook.id))).then(() => {})
  );
}

/** Send a test event to one webhook right away and report the outcome (no retries). */
export function sendTestEvent(webhook: Webhook, appName: string): Promise<DeliveryResult> {
  const messageId: string = "msg_" + crypto.randomBytes(12).toString("hex");
  return deliverOnce(webhook, messageId, buildBody(messageId, { type: "webhook.test", appName }));
}
