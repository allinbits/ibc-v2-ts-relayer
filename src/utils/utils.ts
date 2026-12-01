import {
  Bech32PrefixResponse,
} from "@atomone/atomone-types/cosmos/auth/v1beta1/query.js";
import {
  CommitmentProof, HashOp, LengthOp,
} from "@atomone/atomone-types/cosmos/ics23/v1/proofs.js";
import {
  Any,
} from "@atomone/atomone-types/google/protobuf/any.js";
import {
  Timestamp,
} from "@atomone/atomone-types/google/protobuf/timestamp.js";
import {
  Packet,
} from "@atomone/atomone-types/ibc/core/channel/v1/channel.js";
import {
  Packet as PacketV2,
} from "@atomone/atomone-types/ibc/core/channel/v2/packet.js";
import {
  Height,
} from "@atomone/atomone-types/ibc/core/client/v1/client.js";
import {
  MerkleProof,
} from "@atomone/atomone-types/ibc/core/commitment/v1/commitment.js";
import {
  ClientState as SolomachineV3ClientState,
  ConsensusState as SolomachineV3ConsensusState,
} from "@atomone/atomone-types/ibc/lightclients/solomachine/v3/solomachine.js";
import {
  ClientState as TendermintClientState,
  ConsensusState as TendermintConsensusState,
} from "@atomone/atomone-types/ibc/lightclients/tendermint/v1/tendermint.js";
import {
  ClientState as WasmClientState,
  ConsensusState as WasmConsensusState,
} from "@atomone/atomone-types/ibc/lightclients/wasm/v1/wasm.js";
import {
  PublicKey as ProtoPubKey,
} from "@atomone/atomone-types/tendermint/crypto/keys.js";
import {
  ProofOps,
} from "@atomone/atomone-types/tendermint/crypto/proof.js";
import {
  sha256,
} from "@cosmjs/crypto";
import {
  fromHex, fromUtf8, toBase64, toHex,
} from "@cosmjs/encoding";
import {
  DeliverTxResponse,
  Event,
  fromTendermintEvent,
  QueryClient,
} from "@cosmjs/stargate";
import {
  comet38,
  connectComet,
  ReadonlyDateWithNanoseconds,
  tendermint37,
  ValidatorPubkey as RpcPubKey,
} from "@cosmjs/tendermint-rpc";
import {
  arrayContentEquals,
} from "@cosmjs/utils";
import {
  cosmos, ibc,
} from "@gnolang/gno-types";
import {
  TM2Error,
} from "@gnolang/tm2-js-client";

import {
  BaseIbcClient,
} from "../clients/BaseIbcClient.js";
import {
  Ack, AckV2, ChainType, ChannelHandshakeProof, ConnectionHandshakeProof, PacketV2WithMetadata, PacketWithMetadata,
} from "../types/index.js";

/**
 * Safely extracts an error message from an unknown caught value.
 * Handles Error objects, strings, and other types.
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return String(error);
}

const SAFE_IBC_ID_PATTERN = /^[a-zA-Z0-9._\-\/]+$/;

export function validateIbcIdentifier(value: string, label: string): string {
  if (!SAFE_IBC_ID_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}: "${value}" contains disallowed characters`);
  }
  return value;
}

export async function getPrefix(chainType: ChainType, node: string): Promise<string> {
  if (chainType === ChainType.Cosmos) {
    const tmClient = await connectComet(node);
    try {
      const client = QueryClient.withExtensions(tmClient);
      const res = await client.queryAbci("/cosmos.auth.v1beta1.Query/Bech32Prefix", new Uint8Array());
      return Bech32PrefixResponse.decode(res.value).bech32Prefix;
    }
    finally {
      tmClient.disconnect();
    }
  }
  else if (chainType === ChainType.Ethereum || chainType === ChainType.Arc) {
    return "0x";
  }
  else {
    return "g";
  }
}

export function deepCloneAndMutate<T extends Record<string, unknown>>(
  object: T,
  mutateFn: (deepClonedObject: T) => void,
): Record<string, unknown> {
  const deepClonedObject = structuredClone(object);
  mutateFn(deepClonedObject);

  return deepClonedObject;
}

/**
 * Converts input to base64 with an intentionally loosened return type.
 * Used in deep object mutations for logging where Uint8Array fields are converted
 * to base64 strings. The `any` return type allows assignment to the original field
 * types without type errors.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toBase64AsAny(...input: Parameters<typeof toBase64>): any {
  return toBase64(...input);
}
export function createDeliverTxFailureMessage(result: DeliverTxResponse): string {
  return `Error when broadcasting tx ${result.transactionHash} at height ${result.height}. Code: ${result.code}; Raw log: ${result.rawLog}`;
}

// Detect MsgUpdateClient failures caused by light-client header verification —
// typically a trust-level violation due to validator-set churn between the
// trusted height and the new header. These are recoverable via bisection.
export function isTrustVerifyError(err: unknown): boolean {
  const msg = (err instanceof TM2Error ? err.log : String(err)).toLowerCase();
  return msg.includes("check trusted validators")
    || msg.includes("trust new val set")
    || msg.includes("new val set cannot be trusted");
}

export function toIntHeight(height?: Height): number {
  const revisionHeight = height?.revisionHeight;
  if (revisionHeight === undefined) {
    return 0;
  }
  return Number(revisionHeight);
}

export function ensureIntHeight(height: bigint | Height): number {
  if (typeof height === "bigint") {
    return Number(height);
  }
  return toIntHeight(height);
}

export function subtractBlock(height: Height, count = 1n): Height {
  return {
    revisionNumber: height.revisionNumber,
    revisionHeight: height.revisionHeight - count,
  };
}

const regexRevNum = new RegExp("-([1-9][0-9]*)$");

export function heightQueryString(height: Height): string {
  return `${height.revisionNumber}-${height.revisionHeight}`;
}

export function parseRevisionNumber(chainId: string): bigint {
  const match = chainId.match(regexRevNum);
  if (match && match.length >= 2) {
    return BigInt(match[1]);
  }
  return 0n;
}

const MAX_UINT64 = 2n ** 64n - 1n;

// revisionNumberFor is parseRevisionNumber unless `overrides` names the chain:
// a comma-separated list of `chainId=revision`, e.g. "test-ibc-1=0". It exists
// for a counterparty light client that was set up with a revision the chain id
// does not encode, such as a GnoLightClient deployed with revision 0 for a
// chain id ending in "-1". Every entry must be one chain id, one "=" and a
// uint64: a malformed one throws rather than leave a chain on the revision its
// id encodes, which its counterparty's client would reject.
export function revisionNumberFor(chainId: string, overrides: string | undefined): bigint {
  let found: bigint | undefined;
  for (const raw of (overrides ?? "").split(",")) {
    const entry = raw.trim();
    if (entry === "") {
      continue;
    }
    const parts = entry.split("=").map(part => part.trim());
    if (parts.length !== 2 || parts[0] === "") {
      throw new Error(`revision override "${entry}" must be chainId=revision`);
    }
    const [id, rev] = parts;
    if (!/^\d+$/.test(rev) || BigInt(rev) > MAX_UINT64) {
      throw new Error(`revision override for ${id} must be a uint64, not "${rev}"`);
    }
    if (id === chainId) {
      if (found !== undefined && found !== BigInt(rev)) {
        throw new Error(`revision override for ${chainId} given twice: ${found} and ${rev}`);
      }
      found = BigInt(rev);
    }
  }
  return found ?? parseRevisionNumber(chainId);
}

// may will run the transform if value is defined, otherwise returns undefined
export function may<T, U>(
  transform: (val: T) => U,
  value: T | null | undefined,
): U | undefined {
  return value === undefined || value === null
    ? undefined
    : transform(value);
}

export function mapRpcPubKeyToProto(pubkey?: RpcPubKey): ProtoPubKey | undefined {
  if (pubkey === undefined) {
    return undefined;
  }
  if (pubkey.algorithm === "ed25519") {
    return {
      ed25519: pubkey.data,
      secp256k1: undefined,
    };
  }
  else if (pubkey.algorithm === "secp256k1") {
    return {
      ed25519: undefined,
      secp256k1: pubkey.data,
    };
  }
  else {
    // Exhaustive check - should never reach here based on RpcPubKey type,
    // but handle gracefully for runtime safety
    const _exhaustiveCheck: never = pubkey;
    throw new Error(`Unknown validator pubkey type: ${JSON.stringify(_exhaustiveCheck)}`);
  }
}

export function timestampFromDateNanos(date: ReadonlyDateWithNanoseconds): Timestamp {
  const nanos = (date.getTime() % 1000) * 1000000 + (date.nanoseconds ?? 0);
  return Timestamp.fromPartial({
    seconds: BigInt(Math.floor(date.getTime() / 1000)),
    nanos,
  });
}

export function secondsFromDateNanos(date: ReadonlyDateWithNanoseconds): number {
  return Math.floor(date.getTime() / 1000);
}

export function buildTendermintConsensusState(header: tendermint37.Header): TendermintConsensusState {
  return TendermintConsensusState.fromPartial({
    timestamp: timestampFromDateNanos(header.time),
    root: {
      hash: header.appHash,
    },
    nextValidatorsHash: header.nextValidatorsHash,
  });
}

export function buildGnoConsensusState(header: ibc.lightclients.gno.v1.gno.GnoHeader): ibc.lightclients.gno.v1.gno.ConsensusState {
  return ibc.lightclients.gno.v1.gno.ConsensusState.fromPartial({
    timestamp: header.time,
    root: {
      hash: header.appHash,
    },
    lcType: "10-gno",
    nextValidatorsHash: header.nextValidatorsHash,
  });
}
// Note: we hardcode a number of assumptions, like trust level, clock drift, and assume revisionNumber is 1
export function buildTendermintClientState(
  chainId: string,
  unbondingPeriodSec: number,
  trustPeriodSec: number,
  height: Height,
): TendermintClientState {
  /*
     * Copied here until https://github.com/confio/ics23/issues/36 is resolved
     * https://github.com/confio/ics23/blob/master/js/src/proofs.ts#L11-L26
     */
  const iavlSpec = {
    leafSpec: {
      prefix: Uint8Array.from([0]),
      hash: HashOp.SHA256,
      prehashValue: HashOp.SHA256,
      prehashKey: HashOp.NO_HASH,
      length: LengthOp.VAR_PROTO,
    },
    innerSpec: {
      childOrder: [0, 1],
      minPrefixLength: 4,
      maxPrefixLength: 12,
      childSize: 33,
      emptyChild: new Uint8Array(),
      hash: HashOp.SHA256,
    },
    minDepth: 0,
    maxDepth: 0,
    prehashKeyBeforeComparison: false,
  };
  const tendermintSpec = {
    leafSpec: {
      prefix: Uint8Array.from([0]),
      hash: HashOp.SHA256,
      prehashValue: HashOp.SHA256,
      prehashKey: HashOp.NO_HASH,
      length: LengthOp.VAR_PROTO,
    },
    innerSpec: {
      childOrder: [0, 1],
      minPrefixLength: 1,
      maxPrefixLength: 1,
      childSize: 32,
      emptyChild: new Uint8Array(),
      hash: HashOp.SHA256,
    },
    minDepth: 0,
    maxDepth: 0,
    prehashKeyBeforeComparison: false,
  };

  return TendermintClientState.fromPartial({
    chainId,
    trustLevel: {
      numerator: 1n,
      denominator: 3n,
    },
    unbondingPeriod: {
      seconds: BigInt(unbondingPeriodSec),
      nanos: 0,
    },
    trustingPeriod: {
      seconds: BigInt(trustPeriodSec),
      nanos: 0,
    },
    maxClockDrift: {
      seconds: 20n,
      nanos: 0,
    },
    latestHeight: height,
    proofSpecs: [iavlSpec, tendermintSpec],
    upgradePath: ["upgrade", "upgradedIBCState"],
    allowUpdateAfterExpiry: false,
    allowUpdateAfterMisbehaviour: false,
  });
}

// Note: we hardcode a number of assumptions, like trust level, clock drift, and assume revisionNumber is 1
export function buildGnoClientState(
  chainId: string,
  unbondingPeriodSec: number,
  trustPeriodSec: number,
  height: Height,
): ibc.lightclients.gno.v1.gno.ClientState {
  const {
    HashOp: GnoHashOp, LengthOp: GnoLengthOp,
  } = cosmos.ics23.v1.proofs;
  /*
     * Copied here until https://github.com/confio/ics23/issues/36 is resolved
     * https://github.com/confio/ics23/blob/master/js/src/proofs.ts#L11-L26
     */
  const iavlSpec = {
    leafSpec: {
      prefix: Uint8Array.from([0]),
      hash: GnoHashOp.SHA256,
      prehashValue: GnoHashOp.SHA256,
      prehashKey: GnoHashOp.NO_HASH,
      length: GnoLengthOp.VAR_PROTO,
    },
    innerSpec: {
      childOrder: [0, 1],
      minPrefixLength: 1,
      maxPrefixLength: 1,
      childSize: 32,
      emptyChild: sha256(fromHex("02")),
      hash: GnoHashOp.SHA256,
    },
    minDepth: 5,
    maxDepth: 60,
  };
  const tendermintSpec = {
    leafSpec: {
      prefix: Uint8Array.from([0]),
      hash: GnoHashOp.SHA256,
      prehashValue: GnoHashOp.SHA256,
      prehashKey: GnoHashOp.NO_HASH,
      length: GnoLengthOp.VAR_PROTO,
    },
    innerSpec: {
      childOrder: [0, 1],
      minPrefixLength: 1,
      maxPrefixLength: 1,
      childSize: 32,
      hash: GnoHashOp.SHA256,
    },
  };

  return ibc.lightclients.gno.v1.gno.ClientState.fromPartial({
    chainId,
    trustLevel: {
      numerator: 1n,
      denominator: 3n,
    },
    unbondingPeriod: {
      seconds: BigInt(unbondingPeriodSec),
    },
    trustingPeriod: {
      seconds: BigInt(trustPeriodSec),
    },
    maxClockDrift: {
      seconds: 20n,
    },
    latestHeight: height,
    proofSpecs: [iavlSpec, tendermintSpec],
    upgradePath: ["upgrade", "upgradedIBCState"],
    allowUpdateAfterExpiry: false,
    allowUpdateAfterMisbehaviour: false,
  });
}
export function parsePacketsFromBlockResult(result: tendermint37.BlockResultsResponse | comet38.BlockResultsResponse): Packet[] {
  if ((result as comet38.BlockResultsResponse).finalizeBlockEvents) {
    return parsePacketsFromTendermintEvents([...(result as comet38.BlockResultsResponse).finalizeBlockEvents]);
  }
  else {
    return parsePacketsFromTendermintEvents([...(result as tendermint37.BlockResultsResponse).beginBlockEvents, ...(result as tendermint37.BlockResultsResponse).endBlockEvents]);
  }
}

export function parsePacketsFromBlockResultV2(result: tendermint37.BlockResultsResponse | comet38.BlockResultsResponse): PacketV2[] {
  if ((result as comet38.BlockResultsResponse).finalizeBlockEvents) {
    return parsePacketsFromTendermintEventsV2([...(result as comet38.BlockResultsResponse).finalizeBlockEvents]);
  }
  else {
    return parsePacketsFromTendermintEventsV2([...(result as tendermint37.BlockResultsResponse).beginBlockEvents, ...(result as tendermint37.BlockResultsResponse).endBlockEvents]);
  }
}

/** Those events are normalized to strings already in CosmJS */
export function parsePacketsFromEvents(events: readonly Event[]): Packet[] {
  return events.filter(({
    type,
  }) => type === "send_packet").map(parsePacket);
}

export function parsePacketsFromEventsV2(events: readonly Event[]): PacketV2[] {
  return events.filter(({
    type,
  }) => type === "send_packet").map(parsePacketV2);
}

/**
 * Takes a list of events, finds the send_packet events, stringifies attributes
 * and parsed the events into `Packet`s.
 */
export function parsePacketsFromTendermintEvents(events: readonly (tendermint37.Event)[]): Packet[] {
  return parsePacketsFromEvents(events.map(fromTendermintEvent));
}
export function parsePacketsFromTendermintEventsV2(events: readonly (tendermint37.Event)[]): PacketV2[] {
  return parsePacketsFromEventsV2(events.map(fromTendermintEvent));
}
export const isV2Packet = (packet: Packet | PacketV2): packet is PacketV2 => {
  if ((packet as PacketV2).destinationClient) {
    return true;
  }
  else {
    return false;
  }
};
export function parseHeightAttribute(attribute?: string): Height | undefined {
  /*
     * Note: With cosmjs-types>=0.9.0, I believe this no longer needs to return undefined under any circumstances
     * but will need more extensive testing before refactoring.
     */

  const [timeoutRevisionNumber, timeoutRevisionHeight]
    = attribute?.split("-") ?? [];
  if (!timeoutRevisionHeight || !timeoutRevisionNumber) {
    return undefined;
  }

  const revisionNumber = BigInt(Number.isNaN(Number(timeoutRevisionNumber))
    ? 0
    : timeoutRevisionNumber);
  const revisionHeight = BigInt(Number.isNaN(Number(timeoutRevisionHeight))
    ? 0
    : timeoutRevisionHeight);
  // note: 0 revisionNumber is allowed. If there is bad data, '' or '0-0', we will get 0 for the height
  if (revisionHeight === 0n) {
    return undefined;
  }
  return {
    revisionHeight,
    revisionNumber,
  };
}

export function parsePacket({
  type, attributes,
}: Event): Packet {
  if (type !== "send_packet") {
    throw new Error(`Cannot parse event of type ${type}`);
  }
  const attributesObj: Record<string, string> = {
  };
  for (const {
    key, value,
  } of attributes) {
    attributesObj[key] = value;
  }

  return Packet.fromPartial({
    sequence: may(BigInt, attributesObj.packet_sequence),

    /** identifies the port on the sending chain. */
    sourcePort: attributesObj.packet_src_port,

    /** identifies the channel end on the sending chain. */
    sourceChannel: attributesObj.packet_src_channel,

    /** identifies the port on the receiving chain. */
    destinationPort: attributesObj.packet_dst_port,

    /** identifies the channel end on the receiving chain. */
    destinationChannel: attributesObj.packet_dst_channel,

    /** actual opaque bytes transferred directly to the application module */
    data: attributesObj.packet_data_hex
      ? fromHex(attributesObj.packet_data_hex)
      : undefined,

    /** block height after which the packet times out */
    timeoutHeight: parseHeightAttribute(attributesObj.packet_timeout_height),

    /** block timestamp (in nanoseconds) after which the packet times out */
    timeoutTimestamp: may(BigInt, attributesObj.packet_timeout_timestamp),
  });
}

export function parsePacketV2({
  type, attributes,
}: Event): PacketV2 {
  if (type !== "send_packet") {
    throw new Error(`Cannot parse event of type ${type}`);
  }
  const attributesObj: Record<string, string> = {
  };
  for (const {
    key, value,
  } of attributes) {
    attributesObj[key] = value;
  }
  const data = fromHex(attributesObj.encoded_packet_hex);
  return PacketV2.decode(data);
}
export function parseAcksFromTxEvents(events: readonly Event[]): Ack[] {
  return events
    .filter(({
      type,
    }) => type === "write_acknowledgement")
    .map(parseAck);
}

export function parseAcksFromTxEventsV2(events: readonly Event[]): AckV2[] {
  return events
    .filter(({
      type,
    }) => type === "write_acknowledgement")
    .map(parseAckV2);
}
export function parseAck({
  type, attributes,
}: Event): Ack {
  if (type !== "write_acknowledgement") {
    throw new Error(`Cannot parse event of type ${type}`);
  }
  const attributesObj: Record<string, string | undefined> = {
  };
  for (const {
    key, value,
  } of attributes) {
    attributesObj[key] = value;
  }
  const originalPacket = Packet.fromPartial({
    sequence: may(BigInt, attributesObj.packet_sequence),

    /** identifies the port on the sending chain. */
    sourcePort: attributesObj.packet_src_port,

    /** identifies the channel end on the sending chain. */
    sourceChannel: attributesObj.packet_src_channel,

    /** identifies the port on the receiving chain. */
    destinationPort: attributesObj.packet_dst_port,

    /** identifies the channel end on the receiving chain. */
    destinationChannel: attributesObj.packet_dst_channel,

    /** actual opaque bytes transferred directly to the application module */
    data: attributesObj.packet_data_hex
      ? fromHex(attributesObj.packet_data_hex)
      : undefined,

    /** block height after which the packet times out */
    timeoutHeight: parseHeightAttribute(attributesObj.packet_timeout_height),

    /** block timestamp (in nanoseconds) after which the packet times out */
    timeoutTimestamp: may(BigInt, attributesObj.packet_timeout_timestamp),
  });
  const acknowledgement = fromHex(attributesObj.packet_ack_hex ?? "");
  return {
    acknowledgement,
    originalPacket,
  };
}

export function parseAckV2({
  type, attributes,
}: Event): AckV2 {
  if (type !== "write_acknowledgement") {
    throw new Error(`Cannot parse event of type ${type}`);
  }
  const attributesObj: Record<string, string | undefined> = {
  };
  for (const {
    key, value,
  } of attributes) {
    attributesObj[key] = value;
  }
  if (!attributesObj.encoded_packet_hex) {
    throw new Error("Missing encoded_packet_hex in write_acknowledgement event");
  }
  const originalPacket = PacketV2.decode(fromHex(attributesObj.encoded_packet_hex));
  const acknowledgement = fromHex(attributesObj.encoded_acknowledgement_hex ?? "");
  return {
    acknowledgement,
    originalPacket,
  };
}
// return true if a > b, or a undefined
export function heightGreater(a: Height | undefined, b: Height): boolean {
  if (
    a === undefined
    || (a.revisionHeight === BigInt(0) && a.revisionNumber === BigInt(0))
  ) {
    return true;
  }

  const valid = a.revisionNumber > b.revisionNumber || (a.revisionNumber === b.revisionNumber && a.revisionHeight > b.revisionHeight);
  return valid;
}

/*
 * return true if a > b, or a 0
 * note a is nanoseconds, while b is seconds
 */
export function timeGreater(a: bigint | undefined, b: number): boolean {
  if (a === undefined || a === 0n) {
    return true;
  }
  const valid = Number(a) > b * 1_000_000_000;
  return valid;
}

// in IBC v2 both a and b are in seconds
export function timeGreaterV2(a: bigint | undefined, b: number): boolean {
  if (a === undefined || a === 0n) {
    return true;
  }
  const valid = Number(a) > b;
  return valid;
}
export function mergeUint8Arrays(...arrays: Uint8Array[]): Uint8Array {
  const totalSize = arrays.reduce((acc, e) => acc + e.length, 0);
  const merged = new Uint8Array(totalSize);
  let offset = 0;
  for (const array of arrays) {
    merged.set(array, offset);
    offset += array.length;
  }
  return merged;
}

/*
 * take height and time from receiving chain to see which packets have timed out
 * return [toSubmit, toTimeout].
 * you can advance height, time a block or two into the future if you wish a margin of error
 */
export function splitPendingPackets<T extends (PacketWithMetadata | PacketV2WithMetadata)>(
  currentHeight: Height,
  currentTime: number, // in seconds
  packets: readonly T[],
): {
  readonly toSubmit: readonly T[]
  readonly toTimeout: readonly T[]
} {
  const toSubmit: T[] = [];
  const toTimeout: T[] = [];
  for (const packet of packets) {
    let validPacket: boolean;
    if (isV2Packet(packet.packet)) {
      validPacket = timeGreaterV2(packet.packet.timeoutTimestamp, currentTime);
    }
    else {
      validPacket = heightGreater(packet.packet.timeoutHeight, currentHeight)
        && timeGreater(packet.packet.timeoutTimestamp, currentTime);
    }
    if (validPacket) {
      toSubmit.push(packet);
    }
    else {
      toTimeout.push(packet);
    }
  }
  return {
    toSubmit,
    toTimeout,
  };
}

export function presentPacketData(data: Uint8Array): Record<string, unknown> {
  try {
    return JSON.parse(fromUtf8(data));
  }
  catch {
    return {
      hex: toHex(data),
    };
  }
}

export function presentPacketDataV2(data: Uint8Array): Record<string, unknown> {
  try {
    return JSON.parse(fromUtf8(data));
  }
  catch {
    return {
      hex: toHex(data),
    };
  }
}
export async function prepareConnectionHandshake(
  src: BaseIbcClient,
  dest: BaseIbcClient,
  clientIdSrc: string,
  clientIdDest: string,
  connIdSrc: string,
): Promise<ConnectionHandshakeProof> {
  // ensure the last transaction was committed to the header (one block after it was included)
  await src.waitOneBlock();
  // update client on dest
  const headerHeight = await dest.updateClient(clientIdDest, src);

  // get a proof (for the proven height)
  const proof = await src.getConnectionHandshakeProof(clientIdSrc, connIdSrc, headerHeight);
  return proof;
}

export async function prepareChannelHandshake(
  src: BaseIbcClient,
  dest: BaseIbcClient,
  clientIdDest: string,
  portId: string,
  channelId: string,
): Promise<ChannelHandshakeProof> {
  // ensure the last transaction was committed to the header (one block after it was included)
  await src.waitOneBlock();
  // update client on dest
  const headerHeight = await dest.updateClient(clientIdDest, src);
  // get a proof (for the proven height)
  const proof = await src.getChannelHandshakeProof(portId, channelId, headerHeight);
  return proof;
}

export function checkAndParseOp(op: tendermint37.ProofOp, kind: string, key: Uint8Array): CommitmentProof {
  if (op.type !== kind) {
    throw new Error(`Op expected to be ${kind}, got "${op.type}`);
  }
  if (!arrayContentEquals(key, op.key)) {
    throw new Error(`Proven key different than queried key.\nQuery: ${toHex(key)}\nProven: ${toHex(op.key)}`);
  }
  return CommitmentProof.decode(op.data);
}

export function convertProofsToIcs23(ops: ProofOps): Uint8Array {
  const proofs = ops.ops.map(op => CommitmentProof.decode(op.data));
  const resp = MerkleProof.fromPartial({
    proofs,
  });
  return MerkleProof.encode(resp).finish();
}
export function decodeClientState(clientState: Any) {
  switch (clientState?.typeUrl) {
    case "/ibc.lightclients.tendermint.v1.ClientState":
      return TendermintClientState.decode(clientState.value);
    case "/ibc.lightclients.solomachine.v3.ClientState":
      return SolomachineV3ClientState.decode(clientState.value);
    case "/ibc.lightclients.wasm.v1.ClientState":
      return WasmClientState.decode(clientState.value);
    case "/ibc.lightclients.gno.v1.ClientState":
      return ibc.lightclients.gno.v1.gno.ClientState.decode(clientState.value);
    default:
      throw new Error(`Unexpected client state type: ${clientState?.typeUrl}`);
  }
}

export function decodeConsensusState(consensusState: Any | undefined) {
  switch (consensusState?.typeUrl) {
    case "/ibc.lightclients.tendermint.v1.ConsensusState":
      return TendermintConsensusState.decode(consensusState.value);
    case "/ibc.lightclients.solomachine.v3.ConsensusState":
      return SolomachineV3ConsensusState.decode(consensusState.value);
    case "/ibc.lightclients.wasm.v1.ConsensusState":
      return WasmConsensusState.decode(consensusState.value);
    case "/ibc.lightclients.gno.v1.ConsensusState":
      return ibc.lightclients.gno.v1.gno.ConsensusState.decode(consensusState.value);
    default:
      throw new Error(`Unexpected consensus state type: ${consensusState?.typeUrl}`);
  }
}
