import {
  fromBase64, toBase64,
} from "@cosmjs/encoding";
import {
  describe, expect, it,
} from "vitest";

import type {
  ArcIbcClient,
} from "../arc/IbcClient.js";
import type {
  ArcSnapshot,
} from "../arc/types.js";
import {
  createdClientId, isArcClientId, isRouterClientId, parseArcClientState, parseArcConsensusState, RenderedArcClient,
} from "./arc.js";
import {
  GnoIbcClient,
} from "./IbcClient.js";

const b64 = (n: number, fill: number) => toBase64(new Uint8Array(n).fill(fill));

// The shape of render_arc.gno's output for a client (clients/arc-1).
const rendered: RenderedArcClient = {
  client_state: {
    chain_id: "5042002",
    latest_height: {
      revision_number: 0,
      revision_height: 70498732,
    },
    is_frozen: false,
    trusting_period: "1209600",
    max_clock_drift: "90",
    trust_level_numerator: "1",
    trust_level_denominator: "3",
    registry_address: b64(20, 0x36),
    registry_storage_location: b64(32, 0xb5),
    registry_implementation: b64(20, 0x77),
    ibc_contract_address: b64(20, 0xaa),
    ibc_commitment_slot: b64(32, 0x12),
  },
  last_consensus_state: {
    height: {
      revision_number: 0,
      revision_height: 70498732,
    },
    timestamp: 1793703243,
    block_hash: b64(32, 1),
    state_root: b64(32, 2),
    registry_storage_root: b64(32, 3),
    next_validators: [
      {
        address: b64(20, 4),
        power: "10",
      },
    ],
    next_total_power: "10",
  },
};

describe("Arc client renders", () => {
  it("parses a client state and a consensus state", () => {
    const cs = parseArcClientState(rendered.client_state);
    expect(cs.lcType).toBe("arc");
    expect(cs.chainId).toBe(5042002n);
    expect(cs.latestHeight).toEqual({
      revisionNumber: 0n,
      revisionHeight: 70498732n,
    });
    expect(cs.trustLevel).toEqual({
      numerator: 1n,
      denominator: 3n,
    });
    expect(cs.ibcContractAddress).toEqual(new Uint8Array(20).fill(0xaa));

    const cons = parseArcConsensusState(rendered.last_consensus_state!);
    expect(cons.timestamp.seconds).toBe(1793703243n);
    expect(cons.registryStorageRoot).toEqual(new Uint8Array(32).fill(3));
    expect(cons.nextValidators).toEqual([
      {
        address: new Uint8Array(20).fill(4),
        power: 10n,
      },
    ]);
  });

  it("tells router clients by their ids", () => {
    expect(isArcClientId("arc-1")).toBe(true);
    expect(isRouterClientId("arc-1")).toBe(true);
    expect(isRouterClientId("ethereum-2")).toBe(true);
    expect(isRouterClientId("07-tendermint-0")).toBe(false);
    expect(isArcClientId("archive-1")).toBe(false);
  });

  it("reads the client id a MsgCall returned", () => {
    expect(createdClientId("(\"arc-1\" string)\n")).toBe("arc-1");
    expect(createdClientId("arc-2\n")).toBe("arc-2");
  });
});

/** A GnoIbcClient over a fake render and ethrelay, without the network its constructor reads. */
function gnoClient(render: RenderedArcClient) {
  const sent: {
    what: string
    gas: number
    calls: {
      func: string
      args: string[]
    }[]
  }[] = [];
  const c = Object.create(GnoIbcClient.prototype) as GnoIbcClient;
  Object.assign(c, {
    logger: {
      verbose: () => undefined,
      info: () => undefined,
    },
    renderCoreRealm: async (path: string) => {
      expect(path).toBe("clients/arc-1");
      return render;
    },
    callEthRelay: async (what: string, gas: number, calls: {
      func: string
      args: string[]
    }[]) => {
      sent.push({
        what,
        gas,
        calls,
      });
      return {
        events: [],
        transactionHash: "AB",
        height: 5,
        data: "(\"arc-1\" string)",
      };
    },
  });
  return {
    c,
    sent,
  };
}

const snap = (number: bigint, setIncluded: boolean) => ({
  number,
  setIncluded,
}) as ArcSnapshot;

describe("GnoIbcClient.updateArcClient", () => {
  it("snapshots past the trusted height with its registry root, then updates through ethrelay", async () => {
    const {
      c, sent,
    } = gnoClient(rendered);
    const numbers = [70498732n, 70498733n];
    const seen: {
      root: Uint8Array | undefined
      paths: readonly Uint8Array[]
    }[] = [];
    let waited = 0;
    const src = {
      latestSnapshot: async (root: Uint8Array | undefined, paths: readonly Uint8Array[]) => {
        seen.push({
          root,
          paths,
        });
        return snap(numbers.shift()!, false);
      },
      waitOneBlock: async () => {
        waited++;
      },
      updateHeader: async (trusted: bigint, s: ArcSnapshot) => {
        expect(trusted).toBe(70498732n);
        expect(s.number).toBe(70498733n);
        return Uint8Array.of(9, 9);
      },
      revisionHeight: (h: number) => ({
        revisionNumber: 0n,
        revisionHeight: BigInt(h),
      }),
    } as unknown as ArcIbcClient;
    const paths = [Uint8Array.of(1)];
    const height = await c.updateArcClient("arc-1", src, paths);
    expect(height.revisionHeight).toBe(70498733n);
    // The trusted block itself cannot be proven: one more block was waited for.
    expect(waited).toBe(1);
    expect(seen.every(s => s.paths === paths)).toBe(true);
    expect(seen[0].root).toEqual(fromBase64(rendered.last_consensus_state!.registry_storage_root));
    expect(sent).toHaveLength(1);
    expect(sent[0].calls).toEqual([
      {
        func: "UpdateArcClient",
        args: ["arc-1", toBase64(Uint8Array.of(9, 9))],
      },
    ]);
  });

  it("budgets more gas for an update that reads the validator set", async () => {
    const {
      c, sent,
    } = gnoClient(rendered);
    const src = {
      latestSnapshot: async () => snap(70498740n, true),
      waitOneBlock: async () => undefined,
      updateHeader: async () => Uint8Array.of(1),
      revisionHeight: (h: number) => ({
        revisionNumber: 0n,
        revisionHeight: BigInt(h),
      }),
    } as unknown as ArcIbcClient;
    await c.updateArcClient("arc-1", src);
    const plain = gnoClient(rendered);
    await plain.c.updateArcClient("arc-1", {
      ...src,
      latestSnapshot: async () => snap(70498740n, false),
    } as unknown as ArcIbcClient);
    expect(sent[0].gas).toBeGreaterThan(plain.sent[0].gas);
  });

  it("creates a client from a creation message and reads back its id", async () => {
    const {
      c, sent,
    } = gnoClient(rendered);
    const res = await c.createArcClient(Uint8Array.of(1, 2, 3));
    expect(res.clientId).toBe("arc-1");
    expect(sent[0].calls).toEqual([
      {
        func: "CreateArcClient",
        args: [toBase64(Uint8Array.of(1, 2, 3))],
      },
    ]);
  });
});
