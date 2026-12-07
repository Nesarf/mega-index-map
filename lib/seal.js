// Passphrase sealing for a report that leaves the machine.
//
// The user holds the passphrase, so they can always reopen the file locally and decide for themselves
// whether anyone else ever can. Nothing here stores the key or the passphrase, and nothing here reaches
// the network.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

// Passphrase sealing: the user holds the passphrase, so they can always reopen it locally
// (op=unseal) and decide for themselves whether anyone else ever can.
export function sealWithPassphrase(passphrase, obj) {
  const salt = randomBytes(16);
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(String(passphrase), "utf8"), salt, Buffer.from("mega-index-map:seal:v1", "utf8"), 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  let ct = cipher.update(JSON.stringify(obj), "utf8", "hex");
  ct += cipher.final("hex");
  return { v: 1, kdf: "hkdf-sha256", salt: salt.toString("hex"), iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), ct };
}

export function unsealWithPassphrase(passphrase, rec) {
  try {
    const key = Buffer.from(hkdfSync("sha256", Buffer.from(String(passphrase), "utf8"), Buffer.from(rec.salt, "hex"), Buffer.from("mega-index-map:seal:v1", "utf8"), 32));
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(rec.iv, "hex"));
    d.setAuthTag(Buffer.from(rec.tag, "hex"));
    let plain = d.update(rec.ct, "hex", "utf8");
    plain += d.final("utf8");
    return JSON.parse(plain);
  } catch {
    return { __unsealError: true };
  }
}
