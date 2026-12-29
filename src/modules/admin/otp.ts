import { createHmac, randomBytes } from "node:crypto";
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function newSeed() {
  return Array.from(randomBytes(32), (n) => alphabet[n & 31]).join("");
}
// RFC 6238, 30-second steps, SHA-1, six digits.
export function code(seed: string, step: number) {
  const bits = [...seed]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(
    (bits.match(/.{8}/g) || []).map((b) => parseInt(b, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", key).update(counter).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1000000).padStart(
    6,
    "0",
  );
}
export function validStep(seed: string, value: unknown) {
  const t = Math.floor(Date.now() / 30000);
  return [t, t - 1, t + 1].find((step) => code(seed, step) === value) ?? -1;
}
