import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32
let lastTime = 0;
let lastRand: number[] = [];

/** ULID-style, lexicographically sortable by creation time, monotonic within one process. */
export function ulid(now = Date.now()): string {
  let rand: number[];
  if (now === lastTime) {
    rand = [...lastRand];
    for (let i = rand.length - 1; i >= 0; i--) {
      if (rand[i] < 31) { rand[i]++; break; }
      rand[i] = 0;
    }
  } else {
    rand = Array.from(randomBytes(16), (b) => b % 32);
  }
  lastTime = now;
  lastRand = rand;
  let t = "";
  let n = now;
  for (let i = 0; i < 10; i++) {
    t = ALPHABET[n % 32] + t;
    n = Math.floor(n / 32);
  }
  return t + rand.map((r) => ALPHABET[r]).join("");
}

export function newId(prefix: string): string {
  return `${prefix}_${ulid()}`;
}
