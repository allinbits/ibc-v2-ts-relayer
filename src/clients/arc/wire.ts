/**
 * Encodings of the gno.land Arc light client
 * (gno.land/p/aib/ibc/lightclient/arc/v0, wire.gno), in the wire format of
 * gno.land/p/aib/encoding/wire, and the registry slots the client reads.
 * Mirrors gno-eth-ibc relayer/arc (Go).
 */
import {
  concat, Hex, hexToBytes, keccak256, pad, toHex,
} from "viem";

import {
  encodeMembershipProof, WireWriter,
} from "../ethereum/wire.js";
import {
  ArcCertificate, ArcClientParams, ArcSnapshot, IMPLEMENTATION_SLOT, REGISTRY_ADDRESS, REGISTRY_STORAGE_LOCATION,
} from "./types.js";

/**
 * The wire creation message of the gno.land Arc client (arc.DecodeCreation):
 * the client parameters and snapshot s of its first trusted block, whose
 * registry proof must include the set.
 */
export function encodeCreation(p: ArcClientParams, s: ArcSnapshot): Uint8Array {
  if (!s.setIncluded) {
    throw new Error("a creation snapshot must include the registry's set");
  }
  return new WireWriter()
    .uint(p.chainId).uint(p.trustingPeriod).uint(p.maxClockDrift).uint(p.trustNumerator).uint(p.trustDenominator)
    .blob(hexToBytes(REGISTRY_ADDRESS)).blob(hexToBytes(REGISTRY_STORAGE_LOCATION)).blob(p.router).blob(p.commitmentSlot)
    .blob(s.headerRlp).blobs(s.registry.accountProof).blobs(s.registry.nodes)
    .bytes();
}

/**
 * The wire Header (arc.DecodeHeader) moving a client trusting trustedHeight
 * to snapshot s's block, certified by cert, the certificate of the next
 * block, whose RLP header is certified.
 */
export function encodeHeader(trustedHeight: bigint, cert: ArcCertificate, certified: Uint8Array, s: ArcSnapshot): Uint8Array {
  const w = new WireWriter();
  w.uint(trustedHeight).uint(cert.height).uint(cert.round).blob(cert.blockHash);
  w.uvarint(cert.signatures.length);
  for (const sig of cert.signatures) {
    w.blob(sig.address).blob(sig.signature);
  }
  w.blob(certified).blob(s.headerRlp).blobs(s.registry.accountProof);
  w.blobs(s.setIncluded ? s.registry.nodes : []);
  return w.bytes();
}

/**
 * The wire ethereum.MembershipProof of a router commitment in snapshot s: its
 * account proof and the pooled storage nodes, which hold every proven key's
 * path.
 */
export function routerProof(s: ArcSnapshot): Uint8Array {
  if (!s.router) {
    throw new Error(`snapshot ${s.number} proves no router commitment`);
  }
  return encodeMembershipProof({
    accountProof: s.router.accountProof,
    storageProof: s.router.nodes,
    value: new Uint8Array(),
  });
}

/** What an Arc validator signs for a precommit (the Gno client's certificate.gno). */
export function precommitSignBytes(height: bigint, round: number, blockHash: Uint8Array, address: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + 8 + 4 + 4 + 20 + 1 + 4 + 1 + 32);
  const view = new DataView(out.buffer);
  let off = 0;
  out[off++] = 1;
  view.setBigUint64(off, height, true);
  off += 8;
  view.setUint32(off, 37, true);
  off += 4;
  view.setUint32(off, 42, true);
  off += 4;
  out.set(address, off);
  off += 20;
  out[off++] = 1;
  view.setUint32(off, round, true);
  off += 4;
  out[off++] = 1;
  out.set(blockHash, off);
  return out;
}

const SLOT_MOD = 1n << 256n;

/** s + n modulo 2^256, as a 32-byte slot. */
export function slotAdd(s: Hex, n: bigint): Hex {
  return pad(toHex((BigInt(s) + n) % SLOT_MOD), {
    size: 32,
  });
}

/** The registry slot holding the length of its active set. */
export function setSlot(): Hex {
  return slotAdd(REGISTRY_STORAGE_LOCATION, 1n);
}

/**
 * The registry slots read for an active set of n registrations: the proxy's
 * implementation, the set's length and its n registration ids.
 */
export function setKeys(n: bigint): Hex[] {
  const length = setSlot();
  const values = keccak256(length);
  const keys: Hex[] = [IMPLEMENTATION_SLOT, length];
  for (let i = 0n; i < n; i++) {
    keys.push(slotAdd(values, i));
  }
  return keys;
}

/** The registry slots read for registration id: its status, key length, key and power. */
export function registrationKeys(id: Hex): Hex[] {
  const entry = keccak256(concat([
    pad(id, {
      size: 32,
    }),
    REGISTRY_STORAGE_LOCATION,
  ]));
  const keyLen = slotAdd(entry, 1n);
  return [entry, keyLen, keccak256(keyLen), slotAdd(entry, 2n)];
}
