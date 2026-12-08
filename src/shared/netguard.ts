/**
 * Which URLs core7send will post webhooks to. A webhook URL is operator input that the Worker
 * then requests with a signed body, so it must not point at loopback, private, link-local or
 * other non-public addresses, or at names reserved for local networks.
 *
 * The check is on the URL as written: an IP literal is checked against the reserved ranges
 * (the WHATWG URL parser already turns `0x7f.1` or `2130706433` into dotted form), and a name
 * against the reserved suffixes. IPv6 ranges that carry an IPv4 address inside them (IPv4-mapped
 * and -compatible, NAT64, 6to4, Teredo) are refused whatever that address is, since the network
 * may deliver them to it. Only port 443 is allowed unless the operator allows more.
 *
 * Residual, documented rather than closed: a public name whose DNS points at a private address is
 * not caught here, because the Worker can't resolve a name before fetching it. Redirects are
 * never followed, so a response can't steer a delivery elsewhere.
 */

/** IPv4 ranges that aren't public unicast, as [network, prefix length]. RFC 6890 and friends. */
const IPV4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, including cloud metadata at 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and 255.255.255.255 broadcast
];

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet"];

function ipv4ToInt(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

export function isBlockedIpv4(address: string): boolean {
  const value = ipv4ToInt(address);
  if (value === null) return false;
  return IPV4_BLOCKED.some(([network, bits]) => {
    const base = ipv4ToInt(network) as number;
    const size = 2 ** (32 - bits);
    return value >= base && value < base + size;
  });
}

/** Expands an IPv6 address to eight 16-bit groups, or null if it isn't one. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  // An embedded IPv4 tail, as in ::ffff:192.168.0.1.
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (v4?.[1]) {
    const n = ipv4ToInt(v4[1]);
    if (n === null) return null;
    text = `${text.slice(0, -v4[1].length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [
    ...head,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"),
    ...tail,
  ];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => Number.parseInt(g, 16));
}

export function isBlockedIpv6(address: string): boolean {
  const g = ipv6Groups(address);
  if (!g) return true;
  const [a = 0, b = 0, , , , f = 0, , g7 = 0] = g;
  if (g.every((x) => x === 0)) return true; // unspecified
  if (g.slice(0, 7).every((x) => x === 0) && g7 === 1) return true; // loopback
  if (g.slice(0, 5).every((x) => x === 0) && f === 0xffff) return true; // IPv4-mapped
  // NAT64, 64:ff9b::/96 and the local-use 64:ff9b:1::/48: a translator delivers it to the
  // embedded IPv4 address, which may be anything the translator can reach.
  if (a === 0x64 && b === 0xff9b) return true;
  if (a === 0x2001 && b === 0) return true; // Teredo 2001::/32, which embeds IPv4 addresses
  if (a === 0x2001 && b === 0x0002 && g[2] === 0) return true; // benchmarking 2001:2::/48
  if ((a & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((a & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((a & 0xffc0) === 0xfec0) return true; // site-local, deprecated
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if (a === 0x2002) return true; // 6to4, which embeds an IPv4 address
  if (a === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard 100::/64
  // Anything outside global unicast 2000::/3.
  return (a & 0xe000) !== 0x2000;
}

export interface WebhookUrlOptions {
  /** Ports allowed besides 443, from the WEBHOOK_PORTS setting. */
  ports?: readonly number[];
}

/** Parses WEBHOOK_PORTS, such as `8443, 9443`. Anything that isn't a port is ignored. */
export function parsePorts(value: string | undefined): number[] {
  return (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => /^\d{1,5}$/.test(v))
    .map(Number)
    .filter((n) => n > 0 && n < 65_536);
}

/** Why a URL can't be a webhook target, or null if it can. */
export function webhookUrlProblem(raw: string, options: WebhookUrlOptions = {}): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "not a URL";
  }
  if (url.protocol !== "https:") return "must be https";
  if (url.username || url.password) return "must not contain credentials";
  // The parser drops an explicit :443, so an empty port is 443.
  if (url.port !== "" && !(options.ports ?? []).includes(Number(url.port))) {
    return "must use port 443 (WEBHOOK_PORTS allows others)";
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[")) {
    return isBlockedIpv6(host.slice(1, -1)) ? "points at a non-public address" : null;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return isBlockedIpv4(host) ? "points at a non-public address" : null;
  }
  if (!host.includes(".")) return "must be a fully qualified name";
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return "points at a name reserved for local networks";
  }
  return null;
}
