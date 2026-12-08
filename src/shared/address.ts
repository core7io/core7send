/**
 * Email address handling. Deliberately strict: core7send accepts ordinary addresses with an
 * ASCII domain and refuses anything that could smuggle extra headers or recipients.
 */

const LOCAL_PART = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface Mailbox {
  address: string;
  name?: string;
}

export function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

export function isValidDomain(domain: string): boolean {
  if (domain.length > 253) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every((label) => DOMAIN_LABEL.test(label));
}

/** Returns the address with its domain lowercased, or null when it is not acceptable. */
export function normalizeAddress(input: string): string | null {
  const value = input.trim();
  if (value.length > 254 || hasLineBreak(value)) return null;
  const at = value.lastIndexOf("@");
  if (at <= 0) return null;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1).toLowerCase();
  if (!LOCAL_PART.test(local) || local.startsWith(".") || local.endsWith(".")) return null;
  if (local.includes("..") || !isValidDomain(domain)) return null;
  return `${local}@${domain}`;
}

/** The comparison key for suppression and recipient matching. */
export function addressKey(address: string): string {
  return address.toLowerCase();
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1);
}

/** Parses `address` or `Display Name <address>`. */
export function parseMailbox(input: string): Mailbox | null {
  const value = input.trim();
  if (hasLineBreak(value)) return null;
  const match = /^(.*)<([^<>]+)>$/.exec(value);
  if (!match) {
    const address = normalizeAddress(value);
    return address ? { address } : null;
  }
  const address = normalizeAddress(match[2] ?? "");
  if (!address) return null;
  let name = (match[1] ?? "").trim();
  if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
    name = name.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  if (name.length > 200) return null;
  return name ? { address, name } : { address };
}

/** Formats a mailbox for a header, quoting or RFC 2047 encoding the display name. */
export function formatMailbox(mailbox: Mailbox): string {
  if (!mailbox.name) return mailbox.address;
  const name = mailbox.name;
  if (/[^\x20-\x7e]/.test(name)) {
    const bytes = new TextEncoder().encode(name);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return `=?UTF-8?B?${btoa(binary)}?= <${mailbox.address}>`;
  }
  if (/^[A-Za-z0-9 !#$%&'*+/=?^_`{|}~-]+$/.test(name)) return `${name} <${mailbox.address}>`;
  return `"${name.replace(/(["\\])/g, "\\$1")}" <${mailbox.address}>`;
}
