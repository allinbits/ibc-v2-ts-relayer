import {
  fromBase64,
} from "@cosmjs/encoding";

import {
  ARC_LC_TYPE, ArcClientState, ArcConsensusState,
} from "../arc/types.js";
import {
  isEthereumClientId,
} from "./ethereum.js";

/**
 * The gno.land side of Arc clients hosted by the IBC core realm
 * (gno.land/p/aib/ibc/lightclient/arc/v0). Creations, updates and packets
 * all go through MsgCall to ETH_RELAY_REALM (CreateArcClient,
 * UpdateArcClient; RecvPacket, Acknowledgement and Timeout as for an
 * Ethereum client, with the same storage proofs), whose functions take
 * wire-encoded messages (see ../arc/wire.ts) as []byte arguments.
 */

/** Client ids the core realm gives Arc clients. */
export const isArcClientId = (clientId: string): boolean => clientId.startsWith(`${ARC_LC_TYPE}-`);

/**
 * Clients of a chain running the ICS26 router (Ethereum, Arc): their packets
 * go through ethrelay with storage proofs, and their counterparty's merkle
 * prefix is a single empty element.
 */
export const isRouterClientId = (clientId: string): boolean => isEthereumClientId(clientId) || isArcClientId(clientId);

interface RenderedHeight {
  revision_number: number
  revision_height: number
}

/** The core realm's render of an Arc client state (render_arc.gno); uint64s are decimal strings, bytes base64. */
export interface RenderedArcClientState {
  chain_id: string
  latest_height: RenderedHeight
  is_frozen: boolean
  trusting_period: string
  max_clock_drift: string
  trust_level_numerator: string
  trust_level_denominator: string
  registry_address: string
  registry_storage_location: string
  registry_implementation: string
  ibc_contract_address: string
  ibc_commitment_slot: string
}

/** The core realm's render of an Arc consensus state. */
export interface RenderedArcConsensusState {
  height: RenderedHeight
  timestamp: number
  block_hash: string
  state_root: string
  registry_storage_root: string
  next_validators: {
    address: string
    power: string
  }[]
  next_total_power: string
}

/** The core realm's render of an Arc client (clients/{id}). */
export interface RenderedArcClient {
  client_state: RenderedArcClientState
  last_consensus_state?: RenderedArcConsensusState
}

const parseHeight = (h: RenderedHeight) => ({
  revisionNumber: BigInt(h.revision_number),
  revisionHeight: BigInt(h.revision_height),
});

export function parseArcClientState(r: RenderedArcClientState): ArcClientState {
  return {
    lcType: ARC_LC_TYPE,
    chainId: BigInt(r.chain_id),
    latestHeight: parseHeight(r.latest_height),
    isFrozen: r.is_frozen,
    trustingPeriod: BigInt(r.trusting_period),
    maxClockDrift: BigInt(r.max_clock_drift),
    trustLevel: {
      numerator: BigInt(r.trust_level_numerator),
      denominator: BigInt(r.trust_level_denominator),
    },
    registryAddress: fromBase64(r.registry_address),
    registryStorageLocation: fromBase64(r.registry_storage_location),
    registryImplementation: fromBase64(r.registry_implementation),
    ibcContractAddress: fromBase64(r.ibc_contract_address),
    ibcCommitmentSlot: fromBase64(r.ibc_commitment_slot),
  };
}

export function parseArcConsensusState(r: RenderedArcConsensusState): ArcConsensusState {
  return {
    lcType: ARC_LC_TYPE,
    height: parseHeight(r.height),
    timestamp: {
      seconds: BigInt(r.timestamp),
    },
    blockHash: fromBase64(r.block_hash),
    stateRoot: fromBase64(r.state_root),
    registryStorageRoot: fromBase64(r.registry_storage_root),
    nextValidators: (r.next_validators ?? []).map(v => ({
      address: fromBase64(v.address),
      power: BigInt(v.power),
    })),
    nextTotalPower: BigInt(r.next_total_power),
  };
}

/**
 * The client id a MsgCall to ethrelay.CreateArcClient returned: the VM
 * renders a call's results as `("arc-1" string)`.
 */
export function createdClientId(data: string): string {
  const s = data.trim();
  const m = /^\("((?:[^"\\]|\\.)*)" string\)$/.exec(s);
  return m ? JSON.parse(`"${m[1]}"`) as string : s;
}
