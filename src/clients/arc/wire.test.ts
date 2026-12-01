import {
  readFileSync,
} from "node:fs";

import {
  bytesToHex, Hex, hexToBytes,
} from "viem";
import {
  describe, expect, it,
} from "vitest";

import {
  commitmentSlot,
} from "../ethereum/execution.js";
import {
  encodePacketMsg,
} from "../ethereum/wire.js";
import {
  ArcCertificate, ArcSnapshot, PooledProof,
} from "./types.js";
import {
  encodeCreation, encodeHeader, precommitSignBytes, registrationKeys, routerProof, setKeys, setSlot, slotAdd,
} from "./wire.js";

interface SnapshotVector {
  headerRlp: string
  accountProof: string[]
  nodes: string[]
  setIncluded: boolean
}

// Written by gno-eth-ibc's relayer/cmd/arc-ts-vectors from fixed inputs,
// with the bytes its Go encoders (relayer/arc, relayer/ethgno) produced.
const vectors = JSON.parse(readFileSync(new URL("./testdata/arc-vectors.json", import.meta.url), "utf-8")) as {
  precommit: {
    height: number
    round: number
    blockHash: Hex
    address: Hex
    expected: string
  }
  headers: {
    trustedHeight: number
    certificate: {
      height: number
      round: number
      blockHash: Hex
      signatures: {
        address: Hex
        signature: string
      }[]
    }
    certified: string
    snapshot: SnapshotVector
    expected: string
  }[]
  creation: {
    chainId: number
    trustingPeriod: number
    maxClockDrift: number
    trustNumerator: number
    trustDenominator: number
    router: Hex
    commitmentSlot: Hex
    snapshot: SnapshotVector
    expected: string
  }
  slots: {
    setSlot: Hex
    setKeys3: Hex[]
    registrations: Record<string, Hex[]>
  }
  routerProof: {
    accountProof: string[]
    nodes: string[]
    expected: string
  }
  recvPacket: {
    path: string
    commitmentSlot: Hex
    proofHeight: number
    expected: string
  }
};

const bytes = (h: string) => hexToBytes(`0x${h.replace(/^0x/, "")}`);
const hexOf = (b: Uint8Array) => bytesToHex(b).slice(2);

function pooled(accountProof: string[], nodes: string[]): PooledProof {
  return {
    accountProof: accountProof.map(bytes),
    storageRoot: new Uint8Array(32),
    nodes: nodes.map(bytes),
    values: new Map(),
  };
}

function snapshot(v: SnapshotVector, router?: PooledProof): ArcSnapshot {
  return {
    number: 70498732n,
    timestamp: 0n,
    stateRoot: new Uint8Array(32),
    headerRlp: bytes(v.headerRlp),
    registry: pooled(v.accountProof, v.nodes),
    setIncluded: v.setIncluded,
    router,
  };
}

describe("Arc wire encoding matches the Go relayer", () => {
  it("precommit sign bytes", () => {
    const p = vectors.precommit;
    expect(hexOf(precommitSignBytes(BigInt(p.height), p.round, hexToBytes(p.blockHash), hexToBytes(p.address)))).toBe(p.expected);
  });

  it.each(vectors.headers.map((v, i) => [i, v] as const))("header %i", (_i, v) => {
    const cert: ArcCertificate = {
      height: BigInt(v.certificate.height),
      round: v.certificate.round,
      blockHash: hexToBytes(v.certificate.blockHash),
      signatures: v.certificate.signatures.map(s => ({
        address: hexToBytes(s.address),
        signature: bytes(s.signature),
      })),
    };
    expect(hexOf(encodeHeader(BigInt(v.trustedHeight), cert, bytes(v.certified), snapshot(v.snapshot)))).toBe(v.expected);
  });

  it("creation", () => {
    const c = vectors.creation;
    const got = encodeCreation({
      chainId: BigInt(c.chainId),
      trustingPeriod: BigInt(c.trustingPeriod),
      maxClockDrift: BigInt(c.maxClockDrift),
      trustNumerator: BigInt(c.trustNumerator),
      trustDenominator: BigInt(c.trustDenominator),
      router: hexToBytes(c.router),
      commitmentSlot: hexToBytes(c.commitmentSlot),
    }, snapshot(c.snapshot));
    expect(hexOf(got)).toBe(c.expected);
  });

  it("refuses a creation without the set", () => {
    const c = vectors.creation;
    expect(() => encodeCreation({
      chainId: 1n,
      trustingPeriod: 1n,
      maxClockDrift: 1n,
      trustNumerator: 1n,
      trustDenominator: 3n,
      router: new Uint8Array(20),
      commitmentSlot: new Uint8Array(32),
    }, snapshot({
      ...c.snapshot,
      setIncluded: false,
    }))).toThrow(/set/);
  });

  it("registry slots", () => {
    expect(setSlot()).toBe(vectors.slots.setSlot.toLowerCase());
    expect(setKeys(3n)).toEqual(vectors.slots.setKeys3.map(k => k.toLowerCase()));
    for (const [id, keys] of Object.entries(vectors.slots.registrations)) {
      expect(registrationKeys(id as Hex)).toEqual(keys.map(k => k.toLowerCase()));
    }
  });

  it("slot arithmetic wraps at 2^256", () => {
    expect(slotAdd("0xff", 1n)).toBe(`0x${"0".repeat(61)}100`);
    expect(slotAdd(`0x${"f".repeat(64)}`, 2n)).toBe(`0x${"0".repeat(63)}1`);
  });

  it("router proof and the packet message carrying it", () => {
    const r = vectors.routerProof;
    const s = snapshot(vectors.creation.snapshot, pooled(r.accountProof, r.nodes));
    const proof = routerProof(s);
    expect(hexOf(proof)).toBe(r.expected);

    const p = vectors.recvPacket;
    expect(commitmentSlot(bytes(p.path))).toBe(p.commitmentSlot.toLowerCase());
    const msg = encodePacketMsg({
      sequence: 7n,
      sourceClient: "client-0",
      destinationClient: "arc-1",
      timeoutTimestamp: 1792078494n,
      payloads: [
        {
          sourcePort: "transfer",
          destinationPort: "transfer",
          version: "ics20-1",
          encoding: "application/x-solidity-abi",
          value: Uint8Array.of(0, 1, 2, 3),
        },
      ],
    }, BigInt(p.proofHeight), undefined, proof);
    expect(hexOf(msg)).toBe(p.expected);
  });
});
