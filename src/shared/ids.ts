const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

/** A sortable, prefixed identifier: 10 characters of time, then 16 of randomness. */
export function newId(prefix: string, now: number = Date.now()): string {
  let time = "";
  let t = Math.floor(now);
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let random = "";
  for (const byte of bytes) random += CROCKFORD[byte % 32];
  return `${prefix}_${time}${random}`;
}
