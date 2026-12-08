import crypto from "node:crypto";

export const PROTOCOL_VERSION = "sshed-v1";
const X25519_SPKI_DER_LENGTH = 44;
const GCM_TAG_LENGTH = 16;

export function generatePeerId() {
  return crypto.randomBytes(16).toString("hex");
}

export function generateX25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" });
  return {
    publicKey,
    privateKey,
    publicKeyBase64: publicKeyDer.toString("base64"),
  };
}

export function importX25519PublicKey(base64) {
  if (typeof base64 !== "string") {
    throw new Error("Invalid peer public key.");
  }
  const der = Buffer.from(base64, "base64");
  if (
    der.length !== X25519_SPKI_DER_LENGTH ||
    der.toString("base64") !== base64
  ) {
    throw new Error("Invalid peer public key encoding.");
  }
  return crypto.createPublicKey({ key: der, type: "spki", format: "der" });
}

export function deriveSessionKeys({
  privateKey,
  peerPublicKey,
  initiatorPeerId,
  responderPeerId,
  initiatorPubKeyBase64,
  responderPubKeyBase64,
}) {
  const sharedSecret = crypto.diffieHellman({
    privateKey,
    publicKey: peerPublicKey,
  });

  const transcriptSalt = crypto
    .createHash("sha256")
    .update(
      `${PROTOCOL_VERSION}|${initiatorPeerId}|${responderPeerId}|${initiatorPubKeyBase64}|${responderPubKeyBase64}`,
      "utf8",
    )
    .digest();

  const initiatorToResponderKey = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      sharedSecret,
      transcriptSalt,
      `${PROTOCOL_VERSION}-i2r`,
      32,
    ),
  );
  const responderToInitiatorKey = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      sharedSecret,
      transcriptSalt,
      `${PROTOCOL_VERSION}-r2i`,
      32,
    ),
  );
  const sasBytes = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      sharedSecret,
      transcriptSalt,
      `${PROTOCOL_VERSION}-sas`,
      4,
    ),
  );
  const authContext = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      sharedSecret,
      transcriptSalt,
      `${PROTOCOL_VERSION}-auth`,
      32,
    ),
  );

  const sasNumber = sasBytes.readUInt32BE(0) % 1_000_000;
  const digits = String(sasNumber).padStart(6, "0");
  const verificationCode = `${digits.slice(0, 3)}-${digits.slice(3)}`;

  return {
    transcriptSalt,
    initiatorToResponderKey,
    responderToInitiatorKey,
    verificationCode,
    authContext,
  };
}

export function computeDiscoveryTag(code, peerId) {
  return crypto
    .createHmac("sha256", code)
    .update(`${PROTOCOL_VERSION}-discover:${peerId}`, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("hex");
}

export function computeCodeProof({ code, transcriptSalt, authContext, role }) {
  const stretched = crypto.scryptSync(code, transcriptSalt, 32, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return crypto
    .createHmac("sha256", stretched)
    .update(`${role}|${authContext.toString("hex")}`, "utf8")
    .digest("hex");
}

export function verifyHexEqual(actual, expected) {
  if (
    typeof actual !== "string" ||
    typeof expected !== "string" ||
    actual.length !== expected.length ||
    actual.length === 0 ||
    actual.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(actual) ||
    !/^[0-9a-f]+$/i.test(expected)
  ) {
    return false;
  }
  const a = Buffer.from(actual, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function makeNonce(counter) {
  if (counter < 0n || counter > 0xffffffffffffffffn) {
    throw new Error("Encryption nonce counter overflow.");
  }
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

export function encryptFrame(key, counter, aad, plaintext) {
  const nonce = makeNonce(counter);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([tag, ciphertext]);
}

export function decryptFrame(key, counter, aad, payload) {
  if (payload.length < GCM_TAG_LENGTH) {
    throw new Error("Encrypted frame is too short.");
  }
  const tag = payload.subarray(0, GCM_TAG_LENGTH);
  const ciphertext = payload.subarray(GCM_TAG_LENGTH);
  const nonce = makeNonce(counter);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
