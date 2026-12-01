/**
 * What the gno.land Arc light client verifies, read from Arc's JSON-RPC:
 * commit certificates (arc_getCertificate), RLP block headers, and
 * eth_getProof proofs of the validator registry and of the ICS26 router.
 * Mirrors gno-eth-ibc relayer/arc (Go).
 *
 * Arc's public RPC nodes serve eth_getProof for the latest block only (one
 * has a proof window of 0 blocks, another refuses block numbers), so a
 * snapshot reads every proof at "latest" and identifies the block those
 * proofs are into by its state root, keccak256(accountProof[0]), retrying
 * when consecutive calls land in different states.
 */
import {
  bytesToHex, Hex, hexToBytes, keccak256, pad, toHex,
} from "viem";

import {
  ExecutionHeader,
  executionHeader,
} from "../ethereum/execution.js";
import type {
  EthereumPublicClient,
} from "../ethereum/IbcClient.js";
import {
  ArcCertificate, ArcSnapshot, PooledProof, REGISTRY_ADDRESS,
} from "./types.js";
import {
  registrationKeys, setKeys, setSlot,
} from "./wire.js";

/** The most storage keys one eth_getProof call asks for. */
export const MAX_PROOF_KEYS = 64;
/** The most active registrations the gno-side client reads (MaxValidators). */
export const MAX_VALIDATORS = 256n;
const SNAPSHOT_ATTEMPTS = 20;
const CERTIFICATE_ATTEMPTS = 40;
const CERTIFICATE_RETRY_MS = 250;
/** How many blocks below the head a snapshot's state root is looked for. */
const STATE_ROOT_SEARCH = 16n;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const ZERO_ROOT = new Uint8Array(32);

/** Raised when the latest block moved between the proof calls of one snapshot. */
export class MovedError extends Error {}

interface RawProof {
  accountProof: Hex[]
  storageHash: Hex
  storageProof: {
    key: Hex
    value: Hex
    proof: Hex[]
  }[]
}

interface RawCertificate {
  height: number
  round: number
  block_hash: Hex
  signatures: {
    address: Hex
    signature: string
  }[]
}

/** A storage slot as the map key PooledProof.values uses: 32 bytes, lower-case 0x hex. */
export const slotKey = (slot: Hex): string => pad(slot, {
  size: 32,
}).toLowerCase();

const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Arc's RPCs: certificates from cert, headers and proofs from proof (they may be one node). */
export class ArcRpc {
  public constructor(
    public readonly proof: EthereumPublicClient,
    public readonly cert: EthereumPublicClient,
  ) {}

  /** The commit certificate of height, waiting for it. */
  public async certificate(height: bigint): Promise<ArcCertificate> {
    let raw: RawCertificate | null = null;
    let lastErr: unknown;
    for (let i = 0; i < CERTIFICATE_ATTEMPTS; i++) {
      try {
        raw = await this.cert.request({
          method: "arc_getCertificate",
          params: [Number(height)],
        } as never) as unknown as RawCertificate | null;
        if (raw && BigInt(raw.height) === height) {
          break;
        }
      }
      catch (err) {
        lastErr = err;
      }
      await sleep(CERTIFICATE_RETRY_MS);
    }
    if (!raw || BigInt(raw.height) !== height) {
      throw new Error(`arc_getCertificate(${height}): no certificate yet${lastErr ? `: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ""}`);
    }
    return parseCertificate(raw);
  }

  /** Block n's header and its RLP encoding, checked against the block hash the node reports. */
  public async header(n: bigint): Promise<ExecutionHeader> {
    return executionHeader(this.proof, n);
  }

  public async latestNumber(): Promise<bigint> {
    return this.proof.getBlockNumber({
      cacheTime: 0,
    });
  }

  private async getProof(account: Hex, keys: readonly Hex[]): Promise<RawProof> {
    return await this.proof.request({
      method: "eth_getProof",
      params: [account, keys, "latest"],
    } as never) as unknown as RawProof;
  }

  /**
   * Proves keys of account at the latest block, as a pooled proof, requiring
   * every call to land in state root root (undefined: the first call's).
   */
  public async proveLatest(account: Hex, keys: readonly Hex[], root?: Uint8Array): Promise<{
    proof: PooledProof
    root: Uint8Array
  }> {
    const proof: PooledProof = {
      accountProof: [],
      storageRoot: ZERO_ROOT,
      nodes: [],
      values: new Map(),
    };
    const seen = new Set<string>();
    let stateRoot = root;
    let first = true;
    for (let start = 0; first || start < keys.length; start += MAX_PROOF_KEYS) {
      const r = await this.getProof(account, keys.slice(start, start + MAX_PROOF_KEYS));
      if (r.accountProof.length === 0) {
        throw new Error(`eth_getProof(${account}): empty account proof`);
      }
      const got = hexToBytes(keccak256(r.accountProof[0]));
      if (stateRoot === undefined) {
        stateRoot = got;
      }
      else if (!equalBytes(got, stateRoot)) {
        throw new MovedError("the latest block moved between proofs");
      }
      if (first) {
        proof.accountProof = r.accountProof.map(p => hexToBytes(p));
        proof.storageRoot = hexToBytes(r.storageHash);
        first = false;
      }
      for (const sp of r.storageProof) {
        proof.values.set(slotKey(sp.key), hexToBytes(pad(toHex(BigInt(sp.value)), {
          size: 32,
        })));
        for (const n of sp.proof) {
          const h = keccak256(n);
          if (!seen.has(h)) {
            seen.add(h);
            proof.nodes.push(hexToBytes(n));
          }
        }
      }
    }
    return {
      proof,
      root: stateRoot,
    };
  }

  /**
   * Proves every registry slot the client reads for the active set, in state
   * root root: the proxy's implementation, the set's length, its
   * registration ids, and each registration's status, key length, key and
   * power.
   */
  public async proveSet(root: Uint8Array): Promise<PooledProof> {
    const length = setSlot();
    let {
      proof,
    } = await this.proveLatest(REGISTRY_ADDRESS, [length], root);
    const n = BigInt(bytesToHex(proof.values.get(slotKey(length)) ?? ZERO_ROOT));
    if (n > MAX_VALIDATORS) {
      throw new Error(`registry holds ${n} active registrations, more than the client reads`);
    }
    const keys = setKeys(n);
    ({
      proof,
    } = await this.proveLatest(REGISTRY_ADDRESS, keys, root));
    const ids = keys.slice(2).map(k => bytesToHex(proof.values.get(slotKey(k)) ?? ZERO_ROOT));
    ids.forEach(id => keys.push(...registrationKeys(id)));
    ({
      proof,
    } = await this.proveLatest(REGISTRY_ADDRESS, keys, root));
    return proof;
  }

  /**
   * A snapshot of the latest block, retrying while the chain moves under the
   * proof calls: the registry's proof (with the set's nodes when its storage
   * root is not knownRegistryRoot) and the router's commitments at
   * routerKeys, all into one block's state.
   */
  public async latestSnapshot(knownRegistryRoot: Uint8Array | undefined, router: Hex, routerKeys: readonly Hex[]): Promise<ArcSnapshot> {
    let lastErr: unknown;
    for (let i = 0; i < SNAPSHOT_ATTEMPTS; i++) {
      try {
        return await this.snapshot(knownRegistryRoot, router, routerKeys);
      }
      catch (err) {
        if (!(err instanceof MovedError)) {
          throw err;
        }
        lastErr = err;
      }
    }
    throw new Error(`snapshot: ${(lastErr as Error).message} ${SNAPSHOT_ATTEMPTS} times`);
  }

  private async snapshot(knownRegistryRoot: Uint8Array | undefined, router: Hex, routerKeys: readonly Hex[]): Promise<ArcSnapshot> {
    const first = await this.proveLatest(REGISTRY_ADDRESS, []);
    const root = first.root;
    let registry = first.proof;
    let setIncluded = false;
    if (knownRegistryRoot === undefined || !equalBytes(registry.storageRoot, knownRegistryRoot)) {
      registry = await this.proveSet(root);
      setIncluded = true;
    }
    const routerProof = routerKeys.length > 0
      ? (await this.proveLatest(router, routerKeys, root)).proof
      : undefined;
    const header = await this.findByStateRoot(root);
    return {
      number: header.number,
      timestamp: header.timestamp,
      stateRoot: header.stateRoot,
      headerRlp: header.rlp,
      registry,
      setIncluded,
      router: routerProof,
    };
  }

  /** The recent block whose state root is root. */
  public async findByStateRoot(root: Uint8Array): Promise<ExecutionHeader> {
    const latest = await this.latestNumber();
    for (let n = latest + 2n; n + STATE_ROOT_SEARCH > latest + 2n && n > 0n; n--) {
      let h: ExecutionHeader;
      try {
        h = await this.header(n);
      }
      catch {
        continue; // not produced yet
      }
      if (equalBytes(h.stateRoot, root)) {
        return h;
      }
    }
    throw new Error(`no recent block has state root ${bytesToHex(root)}`);
  }
}

export function parseCertificate(raw: RawCertificate): ArcCertificate {
  return {
    height: BigInt(raw.height),
    round: Number(raw.round),
    blockHash: hexToBytes(raw.block_hash),
    signatures: raw.signatures.map((s) => {
      const signature = Uint8Array.from(Buffer.from(s.signature, "base64"));
      if (signature.length !== 64) {
        throw new Error(`certificate ${raw.height}: malformed signature of ${s.address}`);
      }
      return {
        address: hexToBytes(s.address),
        signature,
      };
    }),
  };
}
