import {
  Height,
} from "@atomone/atomone-types/ibc/core/client/v1/client.js";

/**
 * Types of the Arc light client hosted on gno.land
 * (gno.land/p/aib/ibc/lightclient/arc/v0), as this relayer builds and reads
 * them. Heights of an Arc client are {0, Arc block number}.
 */

export const ARC_LC_TYPE = "arc";

/** Arc testnet. */
export const ARC_TESTNET_CHAIN_ID = 5042002;
/**
 * Arc testnet's official RPC: serves arc_getCertificate, but not
 * eth_getProof. The default certificate RPC of the testnet.
 */
export const ARC_TESTNET_CERT_RPC = "https://rpc.testnet.arc.io";
/**
 * Serves eth_getProof at "latest" (not at block numbers) and clean JSON for
 * eth_* calls, but no certificates. The default proof RPC of the testnet.
 * Blockdaemon's testnet RPC serves both, but at times answers with a
 * compressed body and no Content-Encoding: not a default.
 */
export const ARC_TESTNET_PROOF_RPC = "https://rpc.drpc.testnet.arc.io";

/**
 * The certificate and proof RPCs of a chain: the configured ones, else the
 * known defaults of Arc testnet, else the path's node.
 */
export function arcRpcs(chainId: string, node: string, config: ArcChainConfig): {
  certRpc: string
  proofRpc: string
} {
  const testnet = chainId === String(ARC_TESTNET_CHAIN_ID);
  return {
    certRpc: config.certRpc ?? (testnet ? ARC_TESTNET_CERT_RPC : node),
    proofRpc: config.proofRpc ?? (testnet ? ARC_TESTNET_PROOF_RPC : node),
  };
}

/** The ValidatorRegistry proxy, whose active set the consensus layer reads. */
export const REGISTRY_ADDRESS = "0x3600000000000000000000000000000000000002" as const;
/** The registry's ERC-7201 storage base slot. */
export const REGISTRY_STORAGE_LOCATION = "0xb58da0dce03316992faea3e12c60705b8ac05a309e27e3bc8421e5b271c9d200" as const;
/** The ERC-1967 implementation slot of the registry proxy, pinned at creation. */
export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;

/** One validator's precommit signature in a commit certificate. */
export interface ArcSignature {
  /** 20 bytes. */
  address: Uint8Array
  /** 64 bytes, Ed25519. */
  signature: Uint8Array
}

/** A Malachite commit certificate (arc_getCertificate). */
export interface ArcCertificate {
  height: bigint
  round: number
  blockHash: Uint8Array
  signatures: ArcSignature[]
}

/**
 * An eth_getProof proof of one account: its account proof, its storage root
 * and the union of its storage proofs, each node once, with the values read.
 */
export interface PooledProof {
  accountProof: Uint8Array[]
  storageRoot: Uint8Array
  nodes: Uint8Array[]
  /** Storage value (32 bytes) by slot, as lower-case 0x hex. */
  values: Map<string, Uint8Array>
}

/**
 * A block B and the proofs the client verifies into its state: the
 * registry's (and, when setIncluded, the storage nodes of the set it holds),
 * and the router's commitments at the keys asked for.
 */
export interface ArcSnapshot {
  number: bigint
  timestamp: bigint
  stateRoot: Uint8Array
  headerRlp: Uint8Array
  registry: PooledProof
  setIncluded: boolean
  router?: PooledProof
}

/** Parameters of a new gno.land Arc client. */
export interface ArcClientParams {
  chainId: bigint
  /** Seconds. */
  trustingPeriod: bigint
  /** Seconds. */
  maxClockDrift: bigint
  trustNumerator: bigint
  trustDenominator: bigint
  /** The ICS26 router, 20 bytes. */
  router: Uint8Array
  /** The slot of the router's commitments mapping, 32 bytes. */
  commitmentSlot: Uint8Array
}

export interface ArcClientState {
  lcType: typeof ARC_LC_TYPE
  chainId: bigint
  /** {0, latest trusted block number} */
  latestHeight: Height
  isFrozen: boolean
  trustingPeriod: bigint
  maxClockDrift: bigint
  trustLevel: {
    numerator: bigint
    denominator: bigint
  }
  registryAddress: Uint8Array
  registryStorageLocation: Uint8Array
  registryImplementation: Uint8Array
  ibcContractAddress: Uint8Array
  ibcCommitmentSlot: Uint8Array
}

export interface ArcConsensusState {
  lcType: typeof ARC_LC_TYPE
  height: Height
  /** The block time. */
  timestamp: {
    seconds: bigint
  }
  blockHash: Uint8Array
  /** The state root storage proofs verify against. */
  stateRoot: Uint8Array
  /**
   * The registry's storage root at this block: an update must carry the
   * set's storage nodes when the registry's root has changed since.
   */
  registryStorageRoot: Uint8Array
  nextValidators: {
    address: Uint8Array
    power: bigint
  }[]
  nextTotalPower: bigint
}

export function isArcClientState(clientState: object): clientState is ArcClientState {
  return "lcType" in clientState && clientState.lcType === ARC_LC_TYPE && "registryAddress" in clientState;
}

export function isArcConsensusState(consensusState: object): consensusState is ArcConsensusState {
  return "lcType" in consensusState && consensusState.lcType === ARC_LC_TYPE && "registryStorageRoot" in consensusState;
}

/**
 * Chain-specific settings of an Arc chain, stored with
 * `relayer add-arc-chain` (IStorage.setChainConfig).
 */
export interface ArcChainConfig {
  /** ICS26Router address. */
  router: `0x${string}`
  /**
   * RPC serving arc_getCertificate (a node run with --enable-arc-rpc);
   * defaults to ARC_TESTNET_CERT_RPC on the testnet, else the path's node.
   */
  certRpc?: string
  /**
   * RPC serving eth_getProof at the latest block, and the block headers of
   * the snapshots; defaults to ARC_TESTNET_PROOF_RPC on the testnet, else
   * the path's node.
   */
  proofRpc?: string
  /** The block the router was deployed at (decimal digits): log scans start there. */
  fromBlock?: string
}
