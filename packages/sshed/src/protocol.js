import { EventEmitter } from "node:events";

import {
  PROTOCOL_VERSION,
  computeCodeProof,
  decryptFrame,
  deriveSessionKeys,
  encryptFrame,
  generateX25519KeyPair,
  importX25519PublicKey,
  verifyHexEqual,
} from "./crypto.js";
import { normalizeIp, sanitizeHostAlias } from "./utils.js";

const MAX_FRAME_BYTES = 64 * 1024;
const PEER_ID_RE = /^[0-9a-f]{32}$/;

export class EncryptedChannel extends EventEmitter {
  #socket;
  #buffer = Buffer.alloc(0);
  #encrypted = false;
  #sendKey = null;
  #recvKey = null;
  #aad = null;
  #sendCounter = 0n;
  #recvCounter = 0n;
  #queue = [];
  #waiters = [];
  #closed = false;
  #closeError = null;

  constructor(socket) {
    super();
    this.#socket = socket;
    socket.setNoDelay(true);

    socket.on("data", (chunk) => {
      this.#onData(chunk);
    });
    socket.on("error", (error) => {
      this.#fail(error);
    });
    socket.on("close", () => {
      this.#closed = true;
      const err =
        this.#closeError ?? new Error("Control connection closed by peer.");
      while (this.#waiters.length > 0) {
        const waiter = this.#waiters.shift();
        waiter.reject(err);
      }
      this.emit("close");
    });
  }

  get remoteAddress() {
    return normalizeIp(this.#socket.remoteAddress ?? "");
  }

  get closed() {
    return this.#closed;
  }

  enableEncryption({ sendKey, recvKey, aad }) {
    this.#sendKey = sendKey;
    this.#recvKey = recvKey;
    this.#aad = aad;
    this.#encrypted = true;
  }

  send(message) {
    if (this.#closed || this.#socket.destroyed) {
      return Promise.resolve();
    }
    const raw = Buffer.from(JSON.stringify(message), "utf8");
    const body = this.#encrypted
      ? encryptFrame(this.#sendKey, this.#sendCounter++, this.#aad, raw)
      : raw;
    if (body.length > MAX_FRAME_BYTES) {
      throw new Error("Outgoing message exceeds maximum frame size.");
    }
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    const frame = Buffer.concat([header, body]);

    return new Promise((resolve) => {
      this.#socket.write(frame, () => resolve());
    });
  }

  #decodePayload(payload) {
    let jsonBuf;
    try {
      jsonBuf = this.#encrypted
        ? decryptFrame(this.#recvKey, this.#recvCounter++, this.#aad, payload)
        : payload;
    } catch (error) {
      throw new Error("Encrypted frame authentication failed.", {
        cause: error,
      });
    }

    let message;
    try {
      message = JSON.parse(jsonBuf.toString("utf8"));
    } catch (error) {
      throw new Error("Received malformed control message.", { cause: error });
    }

    if (
      !message ||
      typeof message !== "object" ||
      typeof message.type !== "string"
    ) {
      throw new Error("Received invalid control message.");
    }

    return message;
  }

  nextMessage({ timeoutMs, signal } = {}) {
    if (this.#queue.length > 0) {
      const payload = this.#queue.shift();
      try {
        return Promise.resolve(this.#decodePayload(payload));
      } catch (error) {
        this.#fail(error);
        return Promise.reject(error);
      }
    }
    if (this.#closed) {
      return Promise.reject(
        this.#closeError ?? new Error("Control connection closed."),
      );
    }

    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        resolve: (msg) => {
          cleanup();
          resolve(msg);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };

      const onAbort = () => {
        const idx = this.#waiters.indexOf(waiter);
        if (idx !== -1) {
          this.#waiters.splice(idx, 1);
        }
        waiter.reject(new Error("Operation aborted."));
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      if (timeoutMs != null) {
        timer = setTimeout(() => {
          const idx = this.#waiters.indexOf(waiter);
          if (idx !== -1) {
            this.#waiters.splice(idx, 1);
          }
          waiter.reject(new Error("Timed out waiting for peer response."));
        }, timeoutMs);
        timer.unref();
      }

      if (signal) {
        if (signal.aborted) {
          cleanup();
          reject(new Error("Operation aborted."));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.#waiters.push(waiter);
    });
  }

  drainMessages(handler) {
    while (this.#queue.length > 0) {
      const payload = this.#queue.shift();
      let message;
      try {
        message = this.#decodePayload(payload);
      } catch (error) {
        this.#fail(error);
        return;
      }
      handler(message);
    }
    this.on("message", handler);
  }

  close() {
    if (!this.#socket.destroyed) {
      this.#socket.end();
      const destroyTimer = setTimeout(() => {
        if (!this.#socket.destroyed) {
          this.#socket.destroy();
        }
      }, 250);
      destroyTimer.unref();
    }
  }

  destroy() {
    if (!this.#socket.destroyed) {
      this.#socket.destroy();
    }
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length === 0 || length > MAX_FRAME_BYTES) {
        this.#fail(new Error("Invalid control frame size."));
        return;
      }
      if (this.#buffer.length < 4 + length) {
        return;
      }
      const payload = this.#buffer.subarray(4, 4 + length);
      this.#buffer = this.#buffer.subarray(4 + length);

      if (this.#waiters.length > 0) {
        let message;
        try {
          message = this.#decodePayload(payload);
        } catch (error) {
          this.#fail(error);
          return;
        }
        const waiter = this.#waiters.shift();
        waiter.resolve(message);
      } else if (this.listenerCount("message") > 0) {
        let message;
        try {
          message = this.#decodePayload(payload);
        } catch (error) {
          this.#fail(error);
          return;
        }
        this.emit("message", message);
      } else {
        this.#queue.push(payload);
      }
    }
  }

  #fail(error) {
    if (!this.#closeError) {
      this.#closeError = error;
    }
    if (!this.#socket.destroyed) {
      this.#socket.destroy();
    }
  }
}

export async function performHandshake({
  socket,
  isInitiator,
  selfPeerId,
  selfName,
  code,
  confirmPair,
  onWaitingForPeer,
  handshakeTimeoutMs = 15_000,
  signal,
}) {
  const channel = new EncryptedChannel(socket);
  const keyPair = generateX25519KeyPair();

  try {
    const helloMessage = {
      type: "hello",
      proto: PROTOCOL_VERSION,
      peerId: selfPeerId,
      name: selfName,
      pubKey: keyPair.publicKeyBase64,
    };

    let peerHello;
    let responderHelloSend = null;
    if (isInitiator) {
      await channel.send(helloMessage);
      peerHello = await channel.nextMessage({
        timeoutMs: handshakeTimeoutMs,
        signal,
      });
    } else {
      peerHello = await channel.nextMessage({
        timeoutMs: handshakeTimeoutMs,
        signal,
      });
      responderHelloSend = channel.send(helloMessage);
    }

    if (
      peerHello.type !== "hello" ||
      peerHello.proto !== PROTOCOL_VERSION ||
      typeof peerHello.peerId !== "string" ||
      !PEER_ID_RE.test(peerHello.peerId) ||
      peerHello.peerId === selfPeerId
    ) {
      throw new Error("Peer sent an incompatible handshake.");
    }

    const peerPublicKey = importX25519PublicKey(peerHello.pubKey);
    const peerName = sanitizeHostAlias(
      typeof peerHello.name === "string" ? peerHello.name : "peer",
    );

    const initiatorPeerId = isInitiator ? selfPeerId : peerHello.peerId;
    const responderPeerId = isInitiator ? peerHello.peerId : selfPeerId;
    const initiatorPubKeyBase64 = isInitiator
      ? keyPair.publicKeyBase64
      : peerHello.pubKey;
    const responderPubKeyBase64 = isInitiator
      ? peerHello.pubKey
      : keyPair.publicKeyBase64;

    const derived = deriveSessionKeys({
      privateKey: keyPair.privateKey,
      peerPublicKey,
      initiatorPeerId,
      responderPeerId,
      initiatorPubKeyBase64,
      responderPubKeyBase64,
    });

    channel.enableEncryption({
      sendKey: isInitiator
        ? derived.initiatorToResponderKey
        : derived.responderToInitiatorKey,
      recvKey: isInitiator
        ? derived.responderToInitiatorKey
        : derived.initiatorToResponderKey,
      aad: derived.transcriptSalt,
    });

    if (responderHelloSend) {
      await responderHelloSend;
    }

    if (code) {
      const localRole = isInitiator ? "initiator" : "responder";
      const remoteRole = isInitiator ? "responder" : "initiator";
      const localProof = computeCodeProof({
        code,
        transcriptSalt: derived.transcriptSalt,
        authContext: derived.authContext,
        role: localRole,
      });
      const expectedRemoteProof = computeCodeProof({
        code,
        transcriptSalt: derived.transcriptSalt,
        authContext: derived.authContext,
        role: remoteRole,
      });

      if (isInitiator) {
        await channel.send({ type: "auth", proof: localProof });
        const reply = await channel.nextMessage({
          timeoutMs: handshakeTimeoutMs,
          signal,
        });
        if (reply.type === "reject") {
          throw new Error("Peer rejected the shared code.");
        }
        if (
          reply.type !== "auth" ||
          !verifyHexEqual(reply.proof, expectedRemoteProof)
        ) {
          await channel.send({ type: "reject", reason: "invalid_code" });
          throw new Error("Shared code verification failed.");
        }
      } else {
        const incoming = await channel.nextMessage({
          timeoutMs: handshakeTimeoutMs,
          signal,
        });
        if (
          incoming.type !== "auth" ||
          !verifyHexEqual(incoming.proof, expectedRemoteProof)
        ) {
          await channel.send({ type: "reject", reason: "invalid_code" });
          throw new Error("Shared code verification failed.");
        }
        await channel.send({ type: "auth", proof: localProof });
      }
    } else {
      if (typeof confirmPair !== "function") {
        throw new Error("Interactive confirmation is required without --code.");
      }

      const promptAbort = new AbortController();
      const onOuterAbort = () => promptAbort.abort();
      if (signal) {
        if (signal.aborted) {
          promptAbort.abort();
        } else {
          signal.addEventListener("abort", onOuterAbort, { once: true });
        }
      }

      let peerAccepted = false;
      let peerRejectedReason = null;

      const peerDecisionPromise = channel
        .nextMessage({ signal: promptAbort.signal })
        .then((msg) => {
          if (msg.type === "accept") {
            peerAccepted = true;
            return "accepted";
          }
          peerRejectedReason =
            msg.type === "reject"
              ? "Peer declined the connection."
              : "Peer sent an unexpected message during pairing.";
          promptAbort.abort();
          return "rejected";
        })
        .catch(() => {
          if (!peerAccepted && !peerRejectedReason) {
            peerRejectedReason = "Peer disconnected during pairing.";
            promptAbort.abort();
          }
          return "closed";
        });

      let localAccepted = false;
      try {
        localAccepted = Boolean(
          await confirmPair({
            peerName,
            peerAddress: channel.remoteAddress,
            verificationCode: derived.verificationCode,
            signal: promptAbort.signal,
          }),
        );
      } finally {
        if (signal) {
          signal.removeEventListener("abort", onOuterAbort);
        }
      }

      if (peerRejectedReason) {
        throw new Error(peerRejectedReason);
      }

      if (!localAccepted) {
        promptAbort.abort();
        await channel.send({ type: "reject", reason: "user_declined" });
        throw new Error("Connection declined.");
      }

      await channel.send({ type: "accept" });
      if (!peerAccepted && typeof onWaitingForPeer === "function") {
        onWaitingForPeer(peerName);
      }
      await peerDecisionPromise;

      if (!peerAccepted) {
        throw new Error(peerRejectedReason ?? "Peer declined the connection.");
      }
    }

    return {
      channel,
      peerId: peerHello.peerId,
      peerName,
      peerAddress: channel.remoteAddress,
      verificationCode: derived.verificationCode,
    };
  } catch (error) {
    channel.destroy();
    throw error;
  }
}
