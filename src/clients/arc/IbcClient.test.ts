import {
  Packet as PacketV2,
} from "@atomone/atomone-types/ibc/core/channel/v2/packet.js";
import {
  bytesToHex, Hex, keccak256, pad, toHex,
} from "viem";
import {
  describe, expect, it,
} from "vitest";

import {
  ClientType,
} from "../../types/index.js";
import {
  isArc, isEthereum,
} from "../BaseIbcClient.js";
import {
  commitmentSlot, packetPath,
} from "../ethereum/execution.js";
import {
  ArcIbcClient,
  arcPaths,
} from "./IbcClient.js";
import {
  ArcRpc, slotKey,
} from "./rpc.js";
import {
  ArcSnapshot,
} from "./types.js";
import {
  routerProof,
} from "./wire.js";

const ROUTER = "0x00000000000000000000000000000000000000aa" as const;

const word = (n: bigint): Hex => pad(toHex(n), {
  size: 32,
});

const packet = PacketV2.fromPartial({
  sequence: 7n,
  sourceClient: "client-0",
  destinationClient: "arc-1",
  timeoutTimestamp: 1792078494n,
});

/** An ArcIbcClient over fakes, without the network its constructor reads. */
function arcClient(fakes: {
  rpc?: Partial<ArcRpc>
  publicClient?: Record<string, unknown>
  fromBlock?: string
}): ArcIbcClient {
  const c = Object.create(ArcIbcClient.prototype) as ArcIbcClient;
  Object.assign(c, {
    chainId: "5042002",
    clientType: ClientType.Arc,
    revisionNumber: 0n,
    estimatedBlockTime: 1,
    config: {
      router: ROUTER,
      beacon: "",
      fromBlock: fakes.fromBlock,
    },
    arcConfig: {
      router: ROUTER,
      fromBlock: fakes.fromBlock,
    },
    rpc: fakes.rpc,
    publicClient: fakes.publicClient,
    snapshots: new Map(),
  });
  return c;
}

function snapshotProving(number: bigint, paths: Uint8Array[]): ArcSnapshot {
  return {
    number,
    timestamp: 1_800_000_000n,
    stateRoot: new Uint8Array(32),
    headerRlp: Uint8Array.of(0xc0),
    registry: {
      accountProof: [Uint8Array.of(1)],
      storageRoot: new Uint8Array(32),
      nodes: [],
      values: new Map(),
    },
    setIncluded: false,
    router: {
      accountProof: [Uint8Array.of(2)],
      storageRoot: new Uint8Array(32),
      nodes: [Uint8Array.of(3), Uint8Array.of(4)],
      values: new Map(paths.map((p, i) => [slotKey(commitmentSlot(p)), Uint8Array.from(Buffer.from(word(BigInt(i + 1)).slice(2), "hex"))])),
    },
  };
}

describe("ArcIbcClient", () => {
  it("is an Arc client, not an Ethereum one, to the link", () => {
    const c = arcClient({
    });
    expect(isArc(c)).toBe(true);
    expect(isEthereum(c)).toBe(false);
  });

  it("serves proofs from the snapshot that proved them, and only those", async () => {
    const paths = arcPaths.packets([packet]);
    expect(paths).toEqual([packetPath("client-0", 1, 7n)]);
    let asked: Hex[] = [];
    const c = arcClient({
      rpc: {
        latestSnapshot: async (_root, router, keys) => {
          expect(router).toBe(ROUTER);
          asked = [...keys];
          return snapshotProving(100n, paths);
        },
      },
    });
    const s = await c.latestSnapshot(undefined, paths);
    expect(asked).toEqual(paths.map(commitmentSlot));

    const proof = await c.getPacketProofV2(packet, c.revisionHeight(100));
    expect(proof.proofHeight.revisionHeight).toBe(100n);
    expect(bytesToHex(proof.data)).toBe(word(1n));
    expect(proof.proof).toEqual(routerProof(s));

    // Another height, or a path the snapshot did not prove.
    await expect(c.getPacketProofV2(packet, 99)).rejects.toThrow(/latest state only/);
    await expect(c.getAckProofV2(packet, 100)).rejects.toThrow(/latest state only/);
  });

  it("scans the router's events by block number, (min, max]", async () => {
    const ranges: [bigint, bigint][] = [];
    const c = arcClient({
      fromBlock: "50",
      publicClient: {
        getBlockNumber: async () => 1000n,
        getContractEvents: async ({
          fromBlock, toBlock,
        }: {
          fromBlock: bigint
          toBlock: bigint
        }) => {
          ranges.push([fromBlock, toBlock]);
          return [
            {
              blockNumber: 600n,
              args: {
                packet: {
                  sequence: 1n,
                  sourceClient: "client-0",
                  destClient: "arc-1",
                  timeoutTimestamp: 5n,
                  payloads: [],
                },
              },
            },
          ];
        },
      },
    });
    const sent = await c.querySentPacketsV2("client-0", 500, 700);
    expect(ranges).toEqual([[501n, 700n]]);
    expect(sent.map(p => [p.height, p.packet.sequence])).toEqual([[600, 1n]]);

    // A first scan starts at the router's deployment block, up to the head.
    await c.querySentPacketsV2("client-0", undefined, undefined);
    expect(ranges[1]).toEqual([50n, 1000n]);

    // An RPC behind the bound is not taken for an empty range.
    await expect(c.querySentPacketsV2("client-0", 500, 1001)).rejects.toThrow(/retry later/);
  });

  it("certifies a snapshot's block with its child's certificate", async () => {
    const certifiedHash = keccak256("0x01");
    const c = arcClient({
      rpc: {
        certificate: async (height: bigint) => ({
          height,
          round: 0,
          blockHash: Buffer.from(certifiedHash.slice(2), "hex"),
          signatures: [],
        }),
        header: async (n: bigint) => ({
          rlp: Uint8Array.of(0xc1, n === 101n ? 1 : 0),
          hash: Buffer.from((n === 101n ? certifiedHash : keccak256("0x02")).slice(2), "hex"),
          number: n,
          timestamp: 0n,
          stateRoot: new Uint8Array(32),
        }),
      },
    });
    const header = await c.updateHeader(90n, snapshotProving(100n, []));
    // Trusted height 90, certificate height 101.
    expect(bytesToHex(header.slice(0, 16))).toBe(`0x${90n.toString(16).padStart(16, "0")}${101n.toString(16).padStart(16, "0")}`);

    const mismatched = arcClient({
      rpc: {
        certificate: async (height: bigint) => ({
          height,
          round: 0,
          blockHash: new Uint8Array(32),
          signatures: [],
        }),
        header: async (n: bigint) => ({
          rlp: Uint8Array.of(0xc0),
          hash: Uint8Array.of(1),
          number: n,
          timestamp: 0n,
          stateRoot: new Uint8Array(32),
        }),
      },
    });
    await expect(mismatched.updateHeader(90n, snapshotProving(100n, []))).rejects.toThrow(/another block/);
  });
});
