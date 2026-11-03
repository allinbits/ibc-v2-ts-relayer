import {
  bytesToHex, Hex, hexToBytes, keccak256, pad, toHex, toRlp,
} from "viem";
import {
  describe, expect, it,
} from "vitest";

import type {
  EthereumPublicClient,
} from "../ethereum/IbcClient.js";
import {
  ArcRpc, MAX_PROOF_KEYS, MovedError, parseCertificate, slotKey,
} from "./rpc.js";
import {
  arcRpcs, REGISTRY_ADDRESS,
} from "./types.js";
import {
  registrationKeys, setKeys, setSlot,
} from "./wire.js";

const ROUTER = "0x00000000000000000000000000000000000000aa" as const;

/** One state of the fake chain: a block number, its account and storage. */
interface State {
  number: bigint
  /** Distinguishes the state: accountProof[0], whose hash is the state root. */
  marker: Hex
  storageRoot: Hex
  storage: Record<string, bigint>
}

const word = (n: bigint): Hex => pad(toHex(n), {
  size: 32,
});

/** A block header whose JSON re-encodes to its hash, as executionHeader checks. */
function blockOf(number: bigint, stateRoot: Hex): Record<string, string> {
  const fields: Record<string, string> = {
    parentHash: word(number - 1n),
    sha3Uncles: word(0n),
    miner: "0x0000000000000000000000000000000000000001",
    stateRoot,
    transactionsRoot: word(1n),
    receiptsRoot: word(2n),
    logsBloom: `0x${"00".repeat(256)}`,
    difficulty: "0x0",
    number: toHex(number),
    gasLimit: "0x1c9c380",
    gasUsed: "0x0",
    timestamp: toHex(1_800_000_000n + number),
    extraData: "0x",
    mixHash: word(0n),
    nonce: "0x0000000000000000",
  };
  const q = (v: string): Hex => BigInt(v) === 0n ? "0x" : toHex(BigInt(v));
  const numbers = new Set(["difficulty", "number", "gasLimit", "gasUsed", "timestamp"]);
  const rlp = toRlp(Object.entries(fields).map(([k, v]) => numbers.has(k) ? q(v) : v as Hex));
  return {
    ...fields,
    hash: keccak256(rlp),
  };
}

const stateRoot = (s: State) => keccak256(s.marker);

/**
 * A fake Arc node: eth_getProof at "latest" answers from states[at()], and
 * the blocks around the head carry the states' roots.
 */
function fakeNode(states: State[], opts: {
  /** Which state the i-th eth_getProof call reads (default: the last). */
  at?: (call: number) => number
} = {
}) {
  const calls: {
    account: Hex
    keys: Hex[]
  }[] = [];
  const head = states[states.length - 1].number;
  const client = {
    getBlockNumber: async () => head,
    request: async ({
      method, params,
    }: {
      method: string
      params: unknown[]
    }) => {
      if (method === "eth_getProof") {
        const [account, keys, tag] = params as [Hex, Hex[], string];
        expect(tag).toBe("latest");
        const s = states[opts.at ? opts.at(calls.length) : states.length - 1];
        calls.push({
          account,
          keys,
        });
        return {
          accountProof: [s.marker, account === ROUTER ? "0xa1" : "0xb2"],
          storageHash: s.storageRoot,
          storageProof: keys.map(k => ({
            // Nodes return the keys without leading zeros at times.
            key: toHex(BigInt(k)),
            value: toHex(s.storage[slotKey(k)] ?? 0n),
            proof: ["0xc0ffee", keccak256(k)],
          })),
        };
      }
      if (method === "eth_getBlockByNumber") {
        const n = BigInt(params[0] as string);
        const s = states.find(st => st.number === n);
        if (!s && n > head) {
          return null;
        }
        return blockOf(n, s ? stateRoot(s) : word(n));
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return {
    client: client as unknown as EthereumPublicClient,
    calls,
  };
}

describe("ArcRpc.proveLatest", () => {
  it("pools the storage nodes of every key once, across chunks of keys", async () => {
    const keys = Array.from({
      length: MAX_PROOF_KEYS + 3,
    }, (_, i) => word(BigInt(i + 1)));
    const node = fakeNode([
      {
        number: 10n,
        marker: "0x01",
        storageRoot: word(7n),
        storage: {
          [slotKey(word(2n))]: 5n,
        },
      },
    ]);
    const rpc = new ArcRpc(node.client, node.client);
    const {
      proof, root,
    } = await rpc.proveLatest(ROUTER, keys);
    expect(node.calls.map(c => c.keys.length)).toEqual([MAX_PROOF_KEYS, 3]);
    expect(bytesToHex(root)).toBe(keccak256("0x01"));
    // One shared node, then one per key.
    expect(proof.nodes).toHaveLength(1 + keys.length);
    expect(bytesToHex(proof.storageRoot)).toBe(word(7n));
    expect(bytesToHex(proof.values.get(slotKey(word(2n)))!)).toBe(word(5n));
    expect(bytesToHex(proof.values.get(slotKey(word(3n)))!)).toBe(word(0n));
  });

  it("refuses a chunk read in another state", async () => {
    const states: State[] = [
      {
        number: 10n,
        marker: "0x01",
        storageRoot: word(7n),
        storage: {
        },
      },
      {
        number: 11n,
        marker: "0x02",
        storageRoot: word(7n),
        storage: {
        },
      },
    ];
    const node = fakeNode(states, {
      at: call => call,
    });
    const rpc = new ArcRpc(node.client, node.client);
    const keys = Array.from({
      length: MAX_PROOF_KEYS + 1,
    }, (_, i) => word(BigInt(i)));
    await expect(rpc.proveLatest(ROUTER, keys)).rejects.toBeInstanceOf(MovedError);
  });
});

describe("ArcRpc.latestSnapshot", () => {
  const ids = [word(0x11n), word(0x22n)];
  const registry = (number: bigint, marker: Hex, storageRoot: Hex): State => ({
    number,
    marker,
    storageRoot,
    storage: {
      [slotKey(setSlot())]: 2n,
      [slotKey(setKeys(2n)[2])]: BigInt(ids[0]),
      [slotKey(setKeys(2n)[3])]: BigInt(ids[1]),
    },
  });

  it("reads only the registry's account when its storage root is the trusted one", async () => {
    const node = fakeNode([registry(41n, "0x01", word(9n)), registry(42n, "0x02", word(9n))]);
    const rpc = new ArcRpc(node.client, node.client);
    const s = await rpc.latestSnapshot(hexToBytes(word(9n)), ROUTER, [word(5n)]);
    expect(s.setIncluded).toBe(false);
    expect(s.number).toBe(42n);
    expect(bytesToHex(s.stateRoot)).toBe(keccak256("0x02"));
    expect(node.calls.map(c => [c.account, c.keys])).toEqual([[REGISTRY_ADDRESS, []], [ROUTER, [word(5n)]]]);
    expect(s.router?.values.has(slotKey(word(5n)))).toBe(true);
  });

  it("reads the whole set when the registry changed", async () => {
    const node = fakeNode([registry(42n, "0x02", word(8n))]);
    const rpc = new ArcRpc(node.client, node.client);
    const s = await rpc.latestSnapshot(hexToBytes(word(9n)), ROUTER, []);
    expect(s.setIncluded).toBe(true);
    const registryCalls = node.calls.filter(c => c.account === REGISTRY_ADDRESS).map(c => c.keys);
    const full = [...setKeys(2n), ...registrationKeys(ids[0]), ...registrationKeys(ids[1])];
    expect(registryCalls).toEqual([[], [setSlot()], setKeys(2n), full]);
    // No router keys, no router proof.
    expect(s.router).toBeUndefined();
  });

  it("starts over when the chain moves between the proofs", async () => {
    const states = [registry(41n, "0x01", word(9n)), registry(42n, "0x02", word(9n))];
    // The router proof of the first attempt lands in the next state.
    const node = fakeNode(states, {
      at: call => call === 0 ? 0 : 1,
    });
    const rpc = new ArcRpc(node.client, node.client);
    const s = await rpc.latestSnapshot(hexToBytes(word(9n)), ROUTER, [word(5n)]);
    expect(s.number).toBe(42n);
    expect(node.calls).toHaveLength(4);
  });
});

describe("parseCertificate", () => {
  it("decodes base64 signatures and refuses malformed ones", () => {
    const sig = Buffer.alloc(64, 7).toString("base64");
    const cert = parseCertificate({
      height: 70507662,
      round: 1,
      block_hash: word(3n),
      signatures: [
        {
          address: "0x2012459eddb529fcd8429ba73006a6340ff05232",
          signature: sig,
        },
      ],
    });
    expect(cert.height).toBe(70507662n);
    expect(cert.round).toBe(1);
    expect(cert.signatures[0].signature).toEqual(new Uint8Array(64).fill(7));
    expect(() => parseCertificate({
      height: 1,
      round: 0,
      block_hash: word(3n),
      signatures: [
        {
          address: "0x2012459eddb529fcd8429ba73006a6340ff05232",
          signature: Buffer.alloc(63).toString("base64"),
        },
      ],
    })).toThrow(/malformed/);
  });
});

describe("arcRpcs", () => {
  it("defaults Arc testnet to the official RPC for certificates and drpc for proofs, others to the path's node", () => {
    expect(arcRpcs("5042002", "https://node", {
      router: ROUTER,
    })).toEqual({
      certRpc: "https://rpc.testnet.arc.io",
      proofRpc: "https://rpc.drpc.testnet.arc.io",
    });
    expect(arcRpcs("5042002", "https://node", {
      router: ROUTER,
      certRpc: "https://c",
      proofRpc: "https://p",
    })).toEqual({
      certRpc: "https://c",
      proofRpc: "https://p",
    });
    expect(arcRpcs("5042", "https://node", {
      router: ROUTER,
    })).toEqual({
      certRpc: "https://node",
      proofRpc: "https://node",
    });
  });
});
