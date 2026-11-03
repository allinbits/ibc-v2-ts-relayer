import {
  Packet as PacketV2,
} from "@atomone/atomone-types/ibc/core/channel/v2/packet.js";
import {
  Height,
} from "@atomone/atomone-types/ibc/core/client/v1/client.js";
import {
  Account,
  hexToBytes,
} from "viem";

import {
  AckV2WithMetadata, ClientType, DataProof, HeaderSummary, PacketV2WithMetadata,
} from "../../types/index.js";
import {
  commitmentSlot, packetPath,
} from "../ethereum/execution.js";
import {
  EthereumIbcClient, EthereumIbcClientOptions, newPublicClient,
} from "../ethereum/IbcClient.js";
import * as source from "../ethereum/source.js";
import {
  IBC_STORE_COMMITMENT_SLOT,
} from "../ethereum/sourceAbi.js";
import {
  EthereumClientState, EthereumConsensusState, EthereumHeader, EthereumLightClientHeader,
} from "../ethereum/types.js";
import {
  ArcRpc, slotKey,
} from "./rpc.js";
import {
  ArcChainConfig, ArcClientParams, arcRpcs,
  ArcSnapshot,
} from "./types.js";
import {
  encodeCreation, encodeHeader, routerProof,
} from "./wire.js";

/** Arc testnet produces a block about every half second. */
const ARC_BLOCK_TIME_MS = 500;
/** How many snapshots the client keeps to serve proofs from. */
const KEPT_SNAPSHOTS = 32;
/** Defaults of a new gno.land client of Arc (gno-eth-ibc relayer gno-create-arc-client). */
export const DEFAULT_TRUSTING_PERIOD = 14n * 24n * 3600n;
export const DEFAULT_MAX_CLOCK_DRIFT = 90n;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const toNumber = (h: Height | number): bigint => typeof h === "number" ? BigInt(h) : h.revisionHeight;
const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Arc, Circle's EVM L1 with Malachite (Tendermint BFT) consensus, running
 * the same solidity-ibc-eureka router, ICS20 and GnoLightClient contracts as
 * an Ethereum chain.
 *
 * As a host of gno.land light clients it is an Ethereum chain: the host
 * methods are EthereumIbcClient's (host.ts), with Arc's settings. Arc's
 * finality is instant (its "finalized" block trails the latest by about
 * one), so isEthereum is false for this client and the link treats Arc's
 * writes as final once included.
 *
 * As a source it replaces the beacon chain with Arc's commit certificates:
 * heights are block numbers, and the gno.land Arc client is moved to a block
 * B by B's header, the registry proofs into B's state and the certificate of
 * B+1. Arc's public RPCs serve eth_getProof at the latest block only, so
 * every proof one delivery needs is read with the update, in one snapshot of
 * the latest block (latestSnapshot), and served from it afterwards: the
 * proof getters answer only for the snapshots this client took.
 */
export class ArcIbcClient extends EthereumIbcClient {
  public readonly arcConfig: ArcChainConfig;
  public readonly rpc: ArcRpc;
  private readonly snapshots = new Map<bigint, ArcSnapshot>();

  protected constructor(
    chainId: string,
    rpcEndpoint: string,
    account: Account,
    config: ArcChainConfig,
    options: EthereumIbcClientOptions,
  ) {
    const rpcs = arcRpcs(chainId, rpcEndpoint, config);
    // Arc has no beacon chain: every source method that reads one is
    // overridden below.
    super(chainId, rpcEndpoint, account, {
      router: config.router,
      beacon: "",
      proofRpc: rpcs.proofRpc,
      fromBlock: config.fromBlock,
    }, {
      ...options,
      estimatedBlockTime: options.estimatedBlockTime ?? ARC_BLOCK_TIME_MS,
    }, ClientType.Arc);
    this.arcConfig = config;
    this.rpc = new ArcRpc(this.proofClient, newPublicClient(rpcs.certRpc));
  }

  public static async connectWithSigner(
    rpcEndpoint: string,
    account: Account,
    config: ArcChainConfig,
    options: EthereumIbcClientOptions,
  ): Promise<ArcIbcClient> {
    const chainId = await newPublicClient(rpcEndpoint).getChainId();
    return new ArcIbcClient(chainId.toString(), rpcEndpoint, account, config, options);
  }

  // --- heights are block numbers ---

  private async latestBlock(): Promise<{
    number: bigint
    timestamp: bigint
  }> {
    return this.publicClient.getBlock();
  }

  public async currentHeight(): Promise<number> {
    return Number(await this.publicClient.getBlockNumber({
      cacheTime: 0,
    }));
  }

  public async currentRevision(): Promise<Height> {
    return this.revisionHeight(await this.currentHeight());
  }

  public async timeoutHeight(blocksInFuture: number): Promise<Height> {
    return this.revisionHeight(await this.currentHeight() + blocksInFuture);
  }

  public async header(height: number): Promise<EthereumHeader> {
    const block = await this.publicClient.getBlock({
      blockNumber: BigInt(height),
    });
    return {
      height,
      time: {
        seconds: block.timestamp,
        nanos: 0,
      },
    };
  }

  /**
   * The latest block: an update reads a snapshot of the latest block when
   * it runs, at this height or past it.
   */
  public async latestHeader(): Promise<EthereumHeader> {
    const block = await this.latestBlock();
    return {
      height: Number(block.number),
      time: {
        seconds: block.timestamp,
        nanos: 0,
      },
    };
  }

  public async waitOneBlock(deadline?: number): Promise<void> {
    const block = this.estimatedBlockTime;
    await sleep(deadline === undefined ? block : Math.max(0, Math.min(block, deadline - Date.now())));
  }

  /** A proof at block B is into the state after B, which holds B's events. */
  public async eventProofOffset(_height: number): Promise<number> {
    return 0;
  }

  public async scanHorizon(): Promise<number> {
    return this.currentHeight();
  }

  /** Arc's finalized block, dated by its own number. */
  public async finalizedSnapshot(): Promise<source.FinalizedSnapshot> {
    const block = await this.publicClient.getBlock({
      blockTag: "finalized",
    });
    return {
      number: block.number,
      slot: Number(block.number),
    };
  }

  public async getHeaderSummary(_height: number): Promise<HeaderSummary> {
    throw new Error("misbehaviour monitoring of Arc is not supported by this relayer");
  }

  // --- router events ---

  /**
   * Blocks (minHeight, maxHeight], the link's scan window; without a minimum
   * from the chain config's fromBlock (the router's deployment block), and
   * without a maximum to the latest block.
   */
  private async blockRange(minHeight: number | undefined, maxHeight: number | undefined): Promise<{
    fromBlock: bigint
    toBlock: bigint
  }> {
    const latest = await this.publicClient.getBlockNumber({
      cacheTime: 0,
    });
    if (maxHeight !== undefined && latest < BigInt(maxHeight)) {
      throw new Error(`the Arc RPC is at block ${latest}, not yet at ${maxHeight}: retry later`);
    }
    const floor = BigInt(this.arcConfig.fromBlock ?? "0");
    const from = minHeight === undefined ? floor : BigInt(minHeight) + 1n;
    return {
      fromBlock: from < floor ? floor : from,
      toBlock: maxHeight === undefined ? latest : BigInt(maxHeight),
    };
  }

  public async querySentPacketsV2(clientID: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<PacketV2WithMetadata[]> {
    const range = await this.blockRange(minHeight, maxHeight);
    return (await source.sentPacketLogs(this, clientID, range.fromBlock, range.toBlock)).map(log => ({
      packet: log.packet,
      height: Number(log.blockNumber),
    }));
  }

  public async queryWrittenAcksV2(clientID: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<AckV2WithMetadata[]> {
    const range = await this.blockRange(minHeight, maxHeight);
    return (await source.writtenAckLogs(this, clientID, range.fromBlock, range.toBlock)).map(log => ({
      acknowledgement: log.acknowledgement,
      originalPacket: log.originalPacket,
      height: Number(log.blockNumber),
      txHash: log.txHash,
      txEvents: [],
    }));
  }

  // --- snapshots, updates and proofs ---

  /**
   * Snapshots the latest block with the router commitments at paths (ICS24
   * paths, see packetPath), and keeps it to serve their proofs at its
   * height. knownRegistryRoot is the registry storage root the client to
   * update trusts: the set's nodes are read only when the registry's root
   * differs (undefined: always, as for a creation).
   */
  public async latestSnapshot(knownRegistryRoot: Uint8Array | undefined, paths: readonly Uint8Array[]): Promise<ArcSnapshot> {
    const s = await this.rpc.latestSnapshot(knownRegistryRoot, this.config.router, paths.map(commitmentSlot));
    this.snapshots.set(s.number, s);
    while (this.snapshots.size > KEPT_SNAPSHOTS) {
      this.snapshots.delete(this.snapshots.keys().next().value as bigint);
    }
    return s;
  }

  /**
   * The wire Header moving a client trusting trustedHeight to snapshot s's
   * block B: certified by the commit certificate of B+1, which is waited for.
   */
  public async updateHeader(trustedHeight: bigint, s: ArcSnapshot): Promise<Uint8Array> {
    const next = s.number + 1n;
    const cert = await this.rpc.certificate(next);
    const certified = await this.rpc.header(next);
    if (!equalBytes(certified.hash, cert.blockHash)) {
      throw new Error(`the certificate of block ${next} is for another block than the RPC's`);
    }
    return encodeHeader(trustedHeight, cert, certified.rlp, s);
  }

  /** The creation message of a gno.land client of this chain, trusting its latest block. */
  public async buildCreation(trustPeriodSec?: number | null): Promise<{
    message: Uint8Array
    height: bigint
  }> {
    const s = await this.latestSnapshot(undefined, []);
    const params: ArcClientParams = {
      chainId: BigInt(this.chainId),
      trustingPeriod: trustPeriodSec ? BigInt(trustPeriodSec) : DEFAULT_TRUSTING_PERIOD,
      maxClockDrift: DEFAULT_MAX_CLOCK_DRIFT,
      trustNumerator: 1n,
      trustDenominator: 3n,
      router: hexToBytes(this.config.router),
      commitmentSlot: hexToBytes(IBC_STORE_COMMITMENT_SLOT),
    };
    return {
      message: encodeCreation(params, s),
      height: s.number,
    };
  }

  /** The proof of the router's commitment at path from the snapshot at height. */
  private proveAt(path: Uint8Array, height: bigint): DataProof {
    const s = this.snapshots.get(height);
    const value = s?.router?.values.get(slotKey(commitmentSlot(path)));
    if (!s || !value) {
      throw new Error(`Arc serves proofs of its latest state only, and no snapshot this relayer took at block ${height} proves ${Buffer.from(path).toString("hex")}: take the proof with the update (GnoIbcClient.updateArcClient)`);
    }
    return {
      data: value,
      proof: routerProof(s),
      proofHeight: this.revisionHeight(Number(height)),
    };
  }

  public async getRawReceiptProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    return this.proveAt(packetPath(clientId, 2, sequence), proofHeight.revisionHeight);
  }

  public async getRawPacketCommitmentProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    return this.proveAt(packetPath(clientId, 1, sequence), proofHeight.revisionHeight);
  }

  public async getRawPacketAcknowledgementProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    return this.proveAt(packetPath(clientId, 3, sequence), proofHeight.revisionHeight);
  }

  public async getPacketProofV2(packet: PacketV2, headerHeight: Height | number): Promise<DataProof> {
    return this.proveAt(packetPath(packet.sourceClient, 1, packet.sequence), toNumber(headerHeight));
  }

  public async getAckProofV2(packet: PacketV2, headerHeight: Height | number): Promise<DataProof> {
    return this.proveAt(packetPath(packet.destinationClient, 3, packet.sequence), toNumber(headerHeight));
  }

  public async getTimeoutProofV2(packet: PacketV2, headerHeight: Height | number): Promise<DataProof> {
    return this.proveAt(packetPath(packet.destinationClient, 2, packet.sequence), toNumber(headerHeight));
  }

  // --- Ethereum's light-client data, which Arc does not have ---

  public async buildHeader(_lastHeight: number, _targetHeight?: number, _nextSyncCommitteeKnown?: boolean): Promise<EthereumLightClientHeader> {
    throw new Error("Arc has no sync-committee updates: a gno.land Arc client is updated with GnoIbcClient.updateArcClient");
  }

  public async buildCreateClientArgs(_trustPeriodSec?: number | null): Promise<{
    clientState: EthereumClientState
    consensusState: EthereumConsensusState
  }> {
    throw new Error("Arc has no Ethereum client states: a gno.land Arc client is created from ArcIbcClient.buildCreation");
  }
}

/** The ICS24 paths of the router commitments a batch of deliveries proves. */
export const arcPaths = {
  packets: (packets: readonly PacketV2[]) => packets.map(p => packetPath(p.sourceClient, 1, p.sequence)),
  acks: (packets: readonly PacketV2[]) => packets.map(p => packetPath(p.destinationClient, 3, p.sequence)),
  receipts: (packets: readonly PacketV2[]) => packets.map(p => packetPath(p.destinationClient, 2, p.sequence)),
};
