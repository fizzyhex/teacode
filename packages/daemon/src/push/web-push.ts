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
 */

export interface VapidKeys {
  /** Uncompressed P-256 point (65 bytes), base64url. What browsers call applicationServerKey. */
  publicKey: string;
  /** Private scalar (32 bytes), base64url. */
  privateKey: string;
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string; y: string };
  const pub = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]);
  return { publicKey: pub.toString("base64url"), privateKey: jwk.d };
}

function vapidSigningKey(keys: VapidKeys) {
  const pub = Buffer.from(keys.publicKey, "base64url");
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: keys.privateKey,
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33, 65).toString("base64url"),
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
  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ aud, exp: nowSeconds + 12 * 3600, sub: subject })).toString(
    "base64url",
  );
  const input = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(input), { key: vapidSigningKey(keys), dsaEncoding: "ieee-p1363" });
  return `vapid t=${input}.${signature.toString("base64url")}, k=${keys.publicKey}`;
}

/** Validate a subscription's keys: a P-256 point and a 16-byte auth secret. */
export function validSubscriptionKeys(p256dh: string, auth: string): boolean {
  try {
    const pub = Buffer.from(p256dh, "base64url");
    const secret = Buffer.from(auth, "base64url");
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
  testing: { salt?: Buffer; senderPrivateKey?: Buffer } = {},
): Buffer {
  const uaPublic = Buffer.from(subscription.p256dh, "base64url");
  const authSecret = Buffer.from(subscription.auth, "base64url");
  const salt = testing.salt ?? randomBytes(16);

  const ecdh = createECDH("prime256v1");
  if (testing.senderPrivateKey) ecdh.setPrivateKey(testing.senderPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));

  // One record: the data, then the 0x02 "last record" delimiter.
  const padded = Buffer.concat([Buffer.from(plaintext), Buffer.from([0x02])]);
  if (padded.length + 16 > RECORD_SIZE) throw new Error("Push payload too large");
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}
