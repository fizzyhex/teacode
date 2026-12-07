import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";

/**
 * Web Push with node:crypto only: VAPID (RFC 8292) and the aes128gcm content
 * encoding (RFC 8291 over RFC 8188).
 *
 * Bytes are plain `Uint8Array`s throughout; Node's `Buffer` results are copied
 * into one at once, so this typechecks whichever @types/node is in use.
 */

export type Bytes = Uint8Array<ArrayBuffer>;

/** Copy any byte source (Buffer, ArrayBuffer, Uint8Array) into a plain Uint8Array. */
export function bytes(src: ArrayLike<number> | ArrayBuffer): Bytes {
  return new Uint8Array(src as ArrayLike<number>);
}

export function fromBase64url(s: string): Bytes {
  return bytes(Buffer.from(s, "base64url"));
}

export function toBase64url(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64url");
}

export function utf8(s: string): Bytes {
  return new TextEncoder().encode(s) as Bytes;
}

export function concatBytes(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** HKDF-SHA-256 (extract with `salt`, expand with `info`). */
export function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Bytes {
  return bytes(hkdfSync("sha256", ikm, salt, info, length));
}

export interface VapidKeys {
  /** Uncompressed P-256 point (65 bytes), base64url. What browsers call applicationServerKey. */
  publicKey: string;
  /** Private scalar (32 bytes), base64url. */
  privateKey: string;
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string; y: string };
  const pub = concatBytes(new Uint8Array([0x04]), fromBase64url(jwk.x), fromBase64url(jwk.y));
  return { publicKey: toBase64url(pub), privateKey: jwk.d };
}

function vapidSigningKey(keys: VapidKeys) {
  const pub = fromBase64url(keys.publicKey);
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: keys.privateKey,
      x: toBase64url(pub.subarray(1, 33)),
      y: toBase64url(pub.subarray(33, 65)),
    },
    format: "jwk",
  });
}

/** `Authorization: vapid t=<jwt>, k=<public key>` for a push service endpoint. */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const aud = new URL(endpoint).origin;
  const header = toBase64url(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = toBase64url(utf8(JSON.stringify({ aud, exp: nowSeconds + 12 * 3600, sub: subject })));
  const input = `${header}.${claims}`;
  const signature = bytes(sign("sha256", utf8(input), { key: vapidSigningKey(keys), dsaEncoding: "ieee-p1363" }));
  return `vapid t=${input}.${toBase64url(signature)}, k=${keys.publicKey}`;
}

/** Validate a subscription's keys: a P-256 point and a 16-byte auth secret. */
export function validSubscriptionKeys(p256dh: string, auth: string): boolean {
  try {
    const pub = fromBase64url(p256dh);
    const secret = fromBase64url(auth);
    return pub.length === 65 && pub[0] === 0x04 && secret.length === 16;
  } catch {
    return false;
  }
}

const RECORD_SIZE = 4096;

/**
 * Encrypt `plaintext` for one subscription (RFC 8291, single aes128gcm record).
 * `salt` and `senderPrivateKey` are for test vectors only; normally both are fresh.
 */
export function encryptPayload(
  plaintext: Uint8Array,
  subscription: { p256dh: string; auth: string },
  testing: { salt?: Uint8Array; senderPrivateKey?: Uint8Array } = {},
): Bytes {
  const uaPublic = fromBase64url(subscription.p256dh);
  const authSecret = fromBase64url(subscription.auth);
  const salt = testing.salt ? bytes(testing.salt) : bytes(randomBytes(16));

  const ecdh = createECDH("prime256v1");
  if (testing.senderPrivateKey) ecdh.setPrivateKey(bytes(testing.senderPrivateKey));
  else ecdh.generateKeys();
  const asPublic = bytes(ecdh.getPublicKey());
  const ecdhSecret = bytes(ecdh.computeSecret(uaPublic));

  const keyInfo = concatBytes(utf8("WebPush: info\0"), uaPublic, asPublic);
  const ikm = hkdf(ecdhSecret, authSecret, keyInfo, 32);
  const cek = hkdf(ikm, salt, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, utf8("Content-Encoding: nonce\0"), 12);

  // One record: the data, then the 0x02 "last record" delimiter.
  const padded = concatBytes(plaintext, new Uint8Array([0x02]));
  if (padded.length + 16 > RECORD_SIZE) throw new Error("Push payload too large");
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = concatBytes(bytes(cipher.update(padded)), bytes(cipher.final()), bytes(cipher.getAuthTag()));

  // Header: salt (16) | record size (uint32 BE) | key id length (1) | key id (sender public key).
  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  return concatBytes(header, asPublic, body);
}
