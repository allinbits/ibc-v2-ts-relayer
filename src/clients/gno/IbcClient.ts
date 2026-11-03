/* eslint-disable max-lines */
import {
  Any,
} from "@atomone/atomone-types/google/protobuf/any.js";
import {
  fromTimestamp,
} from "@atomone/atomone-types/helpers.js";
import {
  Order, Packet,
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
  QueryConnectionResponse,
} from "@atomone/atomone-types/ibc/core/connection/v1/query.js";
import {
  ClientState as TendermintClientState,
  ConsensusState as TendermintConsensusState,
  Header as TendermintHeader,
} from "@atomone/atomone-types/ibc/lightclients/tendermint/v1/tendermint.js";
import {
  fromBase64,
  fromHex, toAscii, toBase64, toBech32, toHex,
} from "@cosmjs/encoding";
import {
  GasPrice,
} from "@cosmjs/stargate";
import {
  arrayContentEquals, sleep,
} from "@cosmjs/utils";
import {
  decodeTxMessages,
  fundsToCoins,
  GnoJSONRPCProvider,
  GnoWallet,
  MemFile,
  MemPackage,
  MsgCall,
  MsgEndpoint,
  MsgRun,
} from "@gnolang/gno-js-client";
import {
  ibc,
  tendermint,
} from "@gnolang/gno-types";
import {
  CreateWalletOptions,
  TransactionEndpoint,
  Tx,
  TxFee,
} from "@gnolang/tm2-js-client";
import {
  CommitResponse,
} from "@gnolang/tm2-rpc";
import {
  connectTm2, ReadonlyDateWithNanoseconds, Tm2Client,
} from "@gnolang/tm2-rpc";
import {
  GraphQLClient,
} from "graphql-request";

import {
  Ack, AckV2, AckV2WithMetadata, AckWithMetadata, AnyClientState, AnyConsensusState, BlockResultsResponse, BlockSearchResponse, ChannelHandshakeProof, ChannelInfo, ClientStatus, ClientType, ConnectionHandshakeProof, ConsensusStateSummary, CreateChannelResult, CreateClientResult, CreateConnectionResult, DataProof, FullProof, HeaderSummary, MsgResult, PacketV2WithMetadata, PacketWithMetadata, ProvenQuery, TxSearchResponse,
} from "../../types/index.js";
import {
  parseClientStatus, timestampToNanos,
} from "../../utils/misbehaviour.js";
import {
  buildGnoClientState, buildGnoConsensusState, buildTendermintClientState, checkAndParseOp, convertProofsToIcs23, getErrorMessage, heightQueryString, isTrustVerifyError, mergeUint8Arrays, parsePacketsFromBlockResult, parsePacketsFromBlockResultV2, parsePacketsFromTendermintEvents, parsePacketsFromTendermintEventsV2, parseRevisionNumber, revisionNumberFor, subtractBlock, timestampFromDateNanos, toIntHeight, validateIbcIdentifier,
} from "../../utils/utils.js";
import type {
  ArcIbcClient,
} from "../arc/IbcClient.js";
import {
  BaseIbcClient, BaseIbcClientOptions, isArc, isEthereum, isGno, isTendermint,
} from "../BaseIbcClient.js";
import {
  EthereumClientState, EthereumConsensusState, EthereumLightClientHeader,
} from "../ethereum/types.js";
import {
  encodePacketMsg, WirePacket,
} from "../ethereum/wire.js";
import {
  createdClientId, isRouterClientId, parseArcClientState, parseArcConsensusState, RenderedArcClient, RenderedArcConsensusState,
} from "./arc.js";
import {
  createEthereumClientScript, ETH_RELAY_REALM, parseEthereumClientState, parseEthereumConsensusState, registerEthereumCounterpartyScript, RenderedEthereumClient, RenderedEthereumConsensusState,
} from "./ethereum.js";
import {
  acknowledgement,
  createClientTemplate, recvPacket, registerCounterParty, timeout, updateClientTemplate,
} from "./queries.js";
import {
  parseRenderPage, RENDER_PAGE_LIMIT, renderedCommitment, renderedConsensusState, renderedSequences, RenderList, RenderPage,
} from "./render.js";
import {
  ProofHelper,
} from "./templates/ProofHelper.js";

export type GnoIbcClientOptions = CreateWalletOptions & BaseIbcClientOptions & {
  gasPrice: GasPrice
  gasAdjustment?: number
};

/** Default deposit amount for Gno MsgRun transactions (in ugnot) */
const GNO_DEFAULT_DEPOSIT = 3000000;
/**
 * Storage deposit cap of the ethrelay MsgCalls (in ugnot): a deposit is
 * charged for the storage a call actually adds, and a receive can add far
 * more than an update (the first receive of a denom creates its voucher
 * token), so the cap is generous.
 */
const GNO_ETH_RELAY_MAX_DEPOSIT = 100_000_000;
/** Maximum page size of the IBC core realm's paginated render views */

const GNO_GAS_CREATE_CLIENT = 100_000_000;
const GNO_GAS_UPDATE_CLIENT = 200_000_000;
const GNO_GAS_REGISTER_COUNTERPARTY = 100_000_000;
const GNO_GAS_PER_RECV_PACKET = 160_000_000;
const GNO_GAS_PER_ACK = 140_000_000;
const GNO_GAS_PER_TIMEOUT = 120_000_000;
// Ethereum clients, through gno.land/r/aib/ibc/ethrelay. Measured on a live
// Sepolia client: an update takes 37M to 50M gas, a packet with its storage
// proof 63M to 94M.
const GNO_GAS_ETH_UPDATE_CLIENT = 80_000_000;
const GNO_GAS_ETH_PER_RECV_PACKET = 130_000_000;
const GNO_GAS_ETH_PER_ACK = 100_000_000;
const GNO_GAS_ETH_PER_TIMEOUT = 100_000_000;
// Arc clients (gno-realms ADR 0005, GnoVM gas on testnet data with 21
// validators): creation, which reads the validator set, about 206M; an
// update about 15M, or about 171M when it reads a changed set. Packets carry
// the same storage proofs as Ethereum's.
const GNO_GAS_ARC_CREATE_CLIENT = 400_000_000;
const GNO_GAS_ARC_UPDATE_CLIENT = 60_000_000;
const GNO_GAS_ARC_UPDATE_CLIENT_WITH_SET = 300_000_000;
/** How many blocks updateArcClient waits for Arc to move past the trusted height. */
const ARC_UPDATE_WAIT_BLOCKS = 20;

export interface GnoIbcClientTypes {
  header: ibc.lightclients.gno.v1.gno.GnoHeader
  consensusState: ibc.lightclients.gno.v1.gno.ConsensusState
  clientState: ibc.lightclients.gno.v1.gno.ClientState
  lightClientHeader: ibc.lightclients.gno.v1.gno.Header
}

/** Represents an attribute in a Gno event */
interface GnoEventAttr {
  key: string
  value: string
}

/** Represents a Gno event from GraphQL response */
interface GnoEvent {
  type: string
  attrs: GnoEventAttr[]
}

/** Represents a transaction response from GraphQL */
interface GnoTxResponse {
  block_height: string
  hash: string
  response: {
    events: GnoEvent[]
  }
}

/** Represents the GraphQL response for transaction queries */
interface GnoGraphQLResponse {
  getTransactions: GnoTxResponse[] | null
}

export class GnoIbcClient extends BaseIbcClient<GnoIbcClientTypes> {
  public readonly gasPrice: GasPrice;
  public readonly gasAdjustment: number;
  public readonly sign: GnoWallet;
  public readonly tm: Tm2Client;
  public readonly graphClient: GraphQLClient;
  public readonly addressPrefix: string;

  public static async connectWithSigner(
    endpoint: string,
    queryEndpoint: string,
    signer: GnoWallet,
    options: Partial<GnoIbcClientOptions>,
  ): Promise<GnoIbcClient> {
    options.senderAddress = await signer.getAddress();
    // override any registry setup, use the other options

    const provider = await GnoJSONRPCProvider.create(endpoint);
    const tmClient = await connectTm2(endpoint);
    const graphClient = new GraphQLClient(queryEndpoint);
    const chainId = (await tmClient.status()).nodeInfo.network;
    options.chainId = chainId;
    options.clientType = ClientType.Gno;
    // GNO_REVISION_NUMBERS ("chainId=revision,...") overrides the revision the
    // chain id encodes, to match a counterparty light client set up otherwise.
    options.revisionNumber = revisionNumberFor(chainId, process.env.GNO_REVISION_NUMBERS);
    signer.connect(provider);
    return new GnoIbcClient(
      signer, tmClient, graphClient, options as GnoIbcClientOptions,
    );
  }

  private constructor(
    signingClient: GnoWallet,
    tmClient: Tm2Client,
    graphClient: GraphQLClient,
    options: GnoIbcClientOptions,
  ) {
    super(options);
    this.sign = signingClient;
    this.tm = tmClient;
    this.graphClient = graphClient;
    this.addressPrefix = options.addressPrefix;
    this.gasPrice = options.gasPrice;
    this.gasAdjustment = options.gasAdjustment ?? 1.4;
  }

  public revisionHeight(height: number): Height {
    return Height.fromPartial({
      revisionHeight: BigInt(height),
      revisionNumber: this.revisionNumber,
    });
  }

  public ensureRevisionHeight(height: number | Height): Height {
    if (typeof height === "number") {
      return Height.fromPartial({
        revisionHeight: BigInt(height),
        revisionNumber: this.revisionNumber,
      });
    }
    if (height.revisionNumber !== this.revisionNumber) {
      throw new Error(
        `Using incorrect revisionNumber ${height.revisionNumber} on chain with ${this.revisionNumber}`,
      );
    }
    return height;
  }

  public async timeoutHeight(blocksInFuture: number): Promise<Height> {
    const header = await this.latestHeader();
    return this.revisionHeight(Number(header.height) + blocksInFuture);
  }

  public async getChainId(): Promise<string> {
    this.logger.verbose("Get chain ID");
    return (await this.tm.status()).nodeInfo.network;
  }

  public async header(height: number): Promise<ibc.lightclients.gno.v1.gno.GnoHeader> {
    this.logger.verbose(`Get header for height ${height}`);
    // TODO: expose header method on tmClient and use that
    const resp = await this.tm.blockchain(height, height);
    if (resp.blockMetas.length === 0) {
      throw new Error(`No block found at height ${height}`);
    }
    const blockMeta = resp.blockMetas[0];
    return {
      ...blockMeta.header,
      height: BigInt(blockMeta.header.height),
      time: timestampFromDateNanos(blockMeta.header.time),
      proposerAddress: blockMeta.header.proposerAddress,
    };
  }

  public async latestHeader(): Promise<ibc.lightclients.gno.v1.gno.GnoHeader> {
    // TODO: expose header method on tmClient and use that
    const status = await this.tm.status();
    const block = await this.tm.block(status.syncInfo.latestBlockHeight);
    return {
      ...block.block.header,
      height: BigInt(block.block.header.height),
      time: timestampFromDateNanos(block.block.header.time),
      proposerAddress: block.block.header.proposerAddress,
    };
  }

  public async currentTime(): Promise<ReadonlyDateWithNanoseconds> {
    // const status = await this.tm.status();
    // return status.syncInfo.latestBlockTime;
    return fromTimestamp((await this.latestHeader()).time);
  }

  public async currentHeight(): Promise<number> {
    const status = await this.tm.status();
    return status.syncInfo.latestBlockHeight;
  }

  public async currentRevision(): Promise<Height> {
    const block = await this.currentHeight();
    return this.revisionHeight(block);
  }

  /**
   * Waits until the chain's height moves, polling every estimated block time.
   * With a deadline (epoch milliseconds) it returns once that passes too: a
   * halted chain otherwise holds the caller forever.
   */
  public async waitOneBlock(deadline?: number): Promise<void> {
    // TODO: this works but only for websocket connections, is there some code that falls back to polling in cosmjs?
    // await firstEvent(this.tm.subscribeNewBlockHeader());
    const start = await this.currentHeight();
    for (;;) {
      const wait = deadline === undefined ? this.estimatedBlockTime : Math.min(this.estimatedBlockTime, deadline - Date.now());
      if (wait <= 0) {
        return;
      }
      await sleep(wait);
      if (await this.currentHeight() !== start) {
        return;
      }
    }
  }

  // we may have to wait a bit before a tx returns and making queries on the event log
  /** The tx-indexer's latest indexed block: the events are read from it. */
  public async scanHorizon(): Promise<number> {
    const data = await this.graphClient.request<{
      latestBlockHeight?: unknown
    }>("query latest { latestBlockHeight }");
    const height = data?.latestBlockHeight;
    if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) {
      throw new Error(`tx-indexer answered latestBlockHeight ${JSON.stringify(height)}`);
    }
    return height;
  }

  public async waitForIndexer(): Promise<void> {
    await sleep(this.estimatedIndexerTime);
  }

  public async getGnoCommit(height?: number): Promise<CommitResponse> {
    this.logger.verbose(
      height === undefined
        ? "Get latest commit"
        : `Get commit for height ${height}`,
    );
    const res = await this.tm.commit(height);
    return res;
  }

  /** Returns the unbonding period in seconds */
  public async getUnbondingPeriod(): Promise<number> {
    /*
    const {
      params,
    } = await this.query.staking.params();
    const seconds = Number(params?.unbondingTime?.seconds ?? 0);
    if (!seconds) {
      throw new Error("No unbonding period found");
    }
    this.logger.verbose("Queried unbonding period", {
      seconds,
    });
    */
    // hardcode to 21 days for now, see: https://github.com/gnolang/gno/issues/4829
    const seconds = 60 * 60 * 24 * 21;
    return seconds;
  }

  public async getSignedHeader(height?: number): Promise<ibc.lightclients.gno.v1.gno.SignedHeader> {
    const {
      header: rpcHeader, commit: rpcCommit,
    }
      = await this.getGnoCommit(height);
    const header = ibc.lightclients.gno.v1.gno.GnoHeader.fromPartial({
      ...rpcHeader,
      proposerAddress: rpcHeader.proposerAddress,
      //  dataHash: rpcHeader.dataHash.length > 0 ? rpcHeader.dataHash : sha256(new Uint8Array()),
      //  lastResultsHash: rpcHeader.lastResultsHash.length > 0 ? rpcHeader.lastResultsHash : sha256(new Uint8Array()),
      version: rpcHeader.version,
      height: BigInt(rpcHeader.height),
      time: timestampFromDateNanos(rpcHeader.time),
      lastBlockId: {
        hash: rpcHeader.lastBlockId?.hash,
        partsHeader: {
          hash: rpcHeader.lastBlockId?.parts.hash,
          total: rpcHeader.lastBlockId?.parts.total,
        },
      },
    });

    const signatures = rpcCommit.precommits.map((sig) => {
      if (sig) {
        return {
          ...sig,
          height: BigInt(sig.height),
          round: BigInt(sig.round),
          blockId: {
            hash: sig.blockId?.hash,
            partsHeader: sig.blockId?.parts,
          },
          validatorAddress: sig.validatorAddress,
          validatorIndex: BigInt(sig.validatorIndex),
          timestamp: sig.timestamp && timestampFromDateNanos(sig.timestamp),
        };
      }
      else {
        // Validator did not sign (absent). The precommit slot MUST be kept so
        // positions stay 1:1 with the validator set — the gno light client
        // verifies each signature by index and derives the vote sign-bytes from
        // that index. A `null` element can't be proto-encoded (it also crashes
        // Commit.fromPartial), so emit a zero-value CommitSig instead: the Go
        // consumer detects absent validators via an empty signature and skips
        // them (atomone modules/10-gno ConvertToGnoCommit).
        return ibc.lightclients.gno.v1.gno.CommitSig.fromPartial({
        });
      }
    });
    const commit = ibc.lightclients.gno.v1.gno.Commit.fromPartial({
      blockId: {
        hash: rpcCommit.blockId.hash,
        partsHeader: rpcCommit.blockId.parts,
      },
      precommits: signatures,
    });
    // For the vote sign bytes, it checks (from the commit):
    //   Height, Round, BlockId, TimeStamp, ChainID
    return {
      header,
      commit,
    };
  }

  public async getValidatorSet(height: number): Promise<ibc.lightclients.gno.v1.gno.ValidatorSet> {
    this.logger.verbose(`Get validator set for height ${height}`);
    // we need to query the header to find out who the proposer was, and pull them out
    const {
      proposerAddress,
    } = await this.header(height);
    const validators = await this.tm.validators({
      height,
    });

    // gno computes header.ValidatorsHash as an order-dependent merkle root over
    // its validator set sorted by raw address, and verifies commits via a binary
    // search (GetByAddress) that also assumes that order. AtomOne's
    // ConvertToGnoValidatorSet does NOT re-sort, so we must submit the set in
    // gno's canonical order. Sort by raw address bytes (NOT bech32, which
    // reorders bytes) to match tm2 crypto.Address.Compare.
    const sortedValidators = [...validators.validators].sort((a, b) =>
      Buffer.compare(Buffer.from(a.address), Buffer.from(b.address)),
    );

    const mappedValidators = sortedValidators.map(val => ({
      address: toBech32(this.addressPrefix, val.address),
      pubKey: tendermint.crypto.keys.PublicKey.fromPartial({
        ed25519: val.pubkey.data,
      }),
      votingPower: val.votingPower,
      proposerPriority: val.proposerPriority
        ? BigInt(val.proposerPriority)
        : undefined,
    }));
    const proposer = mappedValidators.find(val =>
      val.address === proposerAddress,
    );
    return ibc.lightclients.gno.v1.gno.ValidatorSet.fromPartial({
      validators: mappedValidators.map((val) => {
        return ibc.lightclients.gno.v1.gno.Validator.fromPartial(val);
      }),
      proposer,
    });
  }

  // this builds a header to update a remote client.
  // you must pass the last known height on the remote side so we can properly generate it.
  // it will update to the latest state of this chain.
  //
  // This is the logic that validates the returned struct:
  // ibc check: https://github.com/cosmos/cosmos-sdk/blob/v0.41.0/x/ibc/light-clients/07-tendermint/types/update.go#L87-L167
  // tendermint check: https://github.com/tendermint/tendermint/blob/v0.34.3/light/verifier.go#L19-L79
  // sign bytes: https://github.com/tendermint/tendermint/blob/v0.34.3/types/validator_set.go#L762-L821
  //   * https://github.com/tendermint/tendermint/blob/v0.34.3/types/validator_set.go#L807-L810
  //   * https://github.com/tendermint/tendermint/blob/v0.34.3/types/block.go#L780-L809
  //   * https://github.com/tendermint/tendermint/blob/bf9e36d02d2eb22f6fe8961d0d7d3d34307ba38e/types/canonical.go#L54-L65
  //
  // For the vote sign bytes, it checks (from the commit):
  //   Height, Round, BlockId, TimeStamp, ChainID
  public async buildHeader(lastHeight: number, targetHeight?: number): Promise<ibc.lightclients.gno.v1.gno.Header> {
    const signedHeader = await this.getSignedHeader(targetHeight);
    // "assert that trustedVals is NextValidators of last trusted header"
    // https://github.com/cosmos/cosmos-sdk/blob/v0.41.0/x/ibc/light-clients/07-tendermint/types/update.go#L74
    const validatorHeight = lastHeight + 1;
    /* eslint @typescript-eslint/no-non-null-assertion: "off" */
    const curHeight = Number(signedHeader.header!.height);
    return ibc.lightclients.gno.v1.gno.Header.fromPartial({
      signedHeader,
      validatorSet: await this.getValidatorSet(curHeight),
      trustedHeight: this.revisionHeight(lastHeight),
      trustedValidators: await this.getValidatorSet(validatorHeight),
    });
  }

  public async getGnoConsensusStateAtHeight(_clientId: string, _consensusHeight?: Height): Promise<AnyConsensusState> {
    throw new Error("Gno LC on Gno not implemented.");
  }

  public async getTendermintConsensusStateAtHeight(clientId: string, consensusHeight?: Height): Promise<TendermintConsensusState> {
    const consensusState = consensusHeight
      ? await this.tm.abciQuery({
        path: "vm/qrender",
        data: Buffer.from(`gno.land/r/aib/ibc/core:clients/${clientId}/consensus_states/${consensusHeight.revisionNumber}/${consensusHeight.revisionHeight}`, "utf-8"),
      })
      : await this.tm.abciQuery({
        path: "vm/qrender",
        data: Buffer.from(`gno.land/r/aib/ibc/core:clients/${clientId}`, "utf-8"),
      });
    if (consensusState.responseBase.error) {
      throw new Error(`Consensus state not found for client ID ${clientId} at height ${consensusHeight}:` + consensusState.responseBase.error);
    }
    try {
      let data = consensusHeight ? JSON.parse(Buffer.from(consensusState.responseBase.data).toString("utf-8")) : JSON.parse(Buffer.from(consensusState.responseBase.data).toString("utf-8")).last_consensus_state;
      if (Array.isArray(data)) {
        if (data.length === 0) {
          throw new Error(`Empty consensus state array for client ID ${clientId}`);
        }
        data = data[data.length - 1];
      }
      return {
        timestamp: {
          seconds: data.timestamp,
          nanos: 0,
        },
        root: {
          hash: fromBase64(data.root),
        },
        nextValidatorsHash: fromBase64(data.next_validators_hash),
      };
    }
    catch (e) {
      throw new Error(`Failed to parse consensus state for client ID ${clientId} at height ${consensusHeight}: ${getErrorMessage(e)}`);
    }
  }

  public async getConsensusStateAtHeight(clientId: string, type: ClientType, consensusHeight?: Height): Promise<AnyConsensusState> {
    if (type === ClientType.Tendermint) {
      return this.getTendermintConsensusStateAtHeight(clientId, consensusHeight);
    }
    if (type === ClientType.Gno) {
      return this.getGnoConsensusStateAtHeight(clientId, consensusHeight);
    }
    if (type === ClientType.Ethereum) {
      return parseEthereumConsensusState(await this.getRenderedEthereumConsensusState(clientId, consensusHeight));
    }
    if (type === ClientType.Arc) {
      return parseArcConsensusState(await this.getRenderedArcConsensusState(clientId, consensusHeight));
    }
    throw new Error(`Unsupported chain type ${type} for getting consensus state.`);
  }

  // Renders a JSON view of the IBC core realm. The realm reports lookup
  // failures as an {"error": ...} body rather than an ABCI error.
  private async renderCoreRealm<T>(path: string): Promise<T> {
    const response = await this.tm.abciQuery({
      path: "vm/qrender",
      data: Buffer.from(`gno.land/r/aib/ibc/core:${path}`, "utf-8"),
    });
    if (response.responseBase.error) {
      throw new Error(`Failed to render ${path}: ${response.responseBase.error}`);
    }
    const data = JSON.parse(Buffer.from(response.responseBase.data).toString("utf-8"));
    if (data && typeof data === "object" && "error" in data) {
      throw new Error(`Failed to render ${path}: ${data.error}`);
    }
    return data as T;
  }

  public async getClientStatus(clientId: string): Promise<ClientStatus> {
    const {
      status,
    } = await this.renderCoreRealm<{
      status: string
    }>(`clients/${validateIbcIdentifier(clientId, "clientId")}/status`);
    return parseClientStatus(status);
  }

  // Misbehaviour checks compare Tendermint consensus states; there is
  // nothing to compare an Ethereum or Arc client's against.
  public async getConsensusStatesAfter(clientId: string, type: ClientType, afterRevisionHeight: bigint, limit: number): Promise<ConsensusStateSummary[]> {
    if (type === ClientType.Ethereum || type === ClientType.Arc) {
      return [];
    }
    // Pages are sorted by height, so read backwards from the last page until
    // reaching heights that were already checked. Every page is read at one
    // height: one pruned between two reads would shift a later state onto
    // an earlier page, and the monitor's cursor past it unchecked.
    const list = await this.openRenderList(`gno.land/r/aib/ibc/core:clients/${validateIbcIdentifier(clientId, "clientId")}/consensus_states`);
    const rendered: ConsensusStateSummary[] = [];
    for (let page = list.first.total; page >= 1; page--) {
      const items = (await list.page(page)).items.map(item => renderedConsensusState(item, clientId));
      const unchecked = items.filter(item => item.revisionHeight > afterRevisionHeight);
      rendered.unshift(...unchecked);
      if (unchecked.length < items.length) {
        break;
      }
    }
    return rendered.slice(0, limit);
  }

  public async getHeaderSummary(height: number): Promise<HeaderSummary> {
    const header = await this.header(height);
    return {
      height,
      timestampNanos: timestampToNanos(header.time),
      appHash: header.appHash,
      nextValidatorsHash: header.nextValidatorsHash,
    };
  }

  // Updates reach the Gno realm as MsgRun transactions whose headers are
  // embedded in generated Gno source, which cannot be decoded reliably. The
  // relayer freezes Gno-hosted clients with submitConflictingHeader instead.
  public async findConflictingHeader(_clientId: string, _height: Height): Promise<Any | undefined> {
    return undefined;
  }

  public async submitMisbehaviour(_clientId: string, _misbehaviour: Any): Promise<MsgResult> {
    throw new Error("Submitting a Misbehaviour message to the Gno IBC realm is not supported; use submitConflictingHeader.");
  }

  public async submitConflictingHeader(clientId: string, src: BaseIbcClient, trustedHeight: number, targetHeight: number): Promise<number> {
    return this.updateClientBisect(clientId, src, trustedHeight, targetHeight);
  }

  public async getLatestClientState(clientId: string, type: ClientType): Promise<AnyClientState> {
    if (type === ClientType.Tendermint) {
      return this.getLatestTendermintClientState(clientId);
    }
    if (type === ClientType.Gno) {
      return this.getLatestGnoClientState(clientId);
    }
    if (type === ClientType.Ethereum) {
      const {
        client_state: clientState,
      } = await this.renderCoreRealm<RenderedEthereumClient>(`clients/${validateIbcIdentifier(clientId, "clientId")}`);
      return parseEthereumClientState(clientState);
    }
    if (type === ClientType.Arc) {
      const {
        client_state: clientState,
      } = await this.renderCoreRealm<RenderedArcClient>(`clients/${validateIbcIdentifier(clientId, "clientId")}`);
      return parseArcClientState(clientState);
    }
    throw new Error(`Unsupported chain type ${type} for getting latest client state.`);
  }

  // The consensus state of an Arc client at a height, or its latest one.
  private async getRenderedArcConsensusState(clientId: string, consensusHeight?: Height): Promise<RenderedArcConsensusState> {
    const path = `clients/${validateIbcIdentifier(clientId, "clientId")}`;
    if (consensusHeight) {
      return this.renderCoreRealm<RenderedArcConsensusState>(
        `${path}/consensus_states/${consensusHeight.revisionNumber}/${consensusHeight.revisionHeight}`,
      );
    }
    const {
      last_consensus_state: latest,
    } = await this.renderCoreRealm<RenderedArcClient>(path);
    if (!latest) {
      throw new Error(`Client ${clientId} has no consensus state at its latest height`);
    }
    return latest;
  }

  // The consensus state of an Ethereum client at a slot, or its latest one.
  private async getRenderedEthereumConsensusState(clientId: string, consensusHeight?: Height): Promise<RenderedEthereumConsensusState> {
    const path = `clients/${validateIbcIdentifier(clientId, "clientId")}`;
    if (consensusHeight) {
      return this.renderCoreRealm<RenderedEthereumConsensusState>(
        `${path}/consensus_states/${consensusHeight.revisionNumber}/${consensusHeight.revisionHeight}`,
      );
    }
    const {
      last_consensus_state: latest,
    } = await this.renderCoreRealm<RenderedEthereumClient>(path);
    if (!latest) {
      throw new Error(`Client ${clientId} has no consensus state at its latest height`);
    }
    return latest;
  }

  public async getLatestTendermintClientState(clientId: string): Promise<TendermintClientState> {
    const clientState = await this.tm.abciQuery({
      path: "vm/qrender",
      data: Buffer.from(`gno.land/r/aib/ibc/core:clients/${clientId}`, "utf-8"),
    });
    if (clientState.responseBase.error) {
      throw new Error(`Client state not found for client ID ${clientId}: ${clientState.responseBase.error}`);
    }
    try {
      const data = JSON.parse(Buffer.from(clientState.responseBase.data).toString("utf-8"));
      const clientStateTm = buildTendermintClientState(data.client_state.chain_id, data.client_state.unbonding_period, data.client_state.trusting_period,
        {
          revisionNumber: BigInt(data.client_state.latest_height.revision_number),
          revisionHeight: BigInt(data.client_state.latest_height.revision_height),
        });
      clientStateTm.frozenHeight = {
        revisionNumber: BigInt(data.client_state.frozen_height.revision_number),
        revisionHeight: BigInt(data.client_state.frozen_height.revision_height),
      };
      clientStateTm.trustLevel = {
        numerator: BigInt(data.client_state.trust_level.numerator),
        denominator: BigInt(data.client_state.trust_level.denominator),
      };
      clientStateTm.maxClockDrift = {
        seconds: BigInt(data.client_state.max_clock_drift),
        nanos: 0,
      };

      return clientStateTm;
    }
    catch (e) {
      throw new Error(`Failed to parse client state: ${getErrorMessage(e)}`);
    }
  }

  public async getLatestGnoClientState(_clientId: string): Promise<ibc.lightclients.gno.v1.gno.ClientState> {
    throw new Error("Gno LC on Gno not implemented.");
  }

  // trustedHeight must be proven by the client on the destination chain
  // and include a proof for the connOpenInit (eg. must be 1 or more blocks after the
  // block connOpenInit Tx was in).
  //
  // pass a header height that was previously updated to on the remote chain using updateClient.
  // note: the queries will be for the block before this header, so the proofs match up (appHash is on H+1)
  public async getConnectionHandshakeProof(
    _clientId: string,
    _connectionId: string,
    _headerHeight: Height | number,
  ): Promise<ConnectionHandshakeProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getChannelHandshakeProof(
    _portId: string,
    _channelId: string,
    _headerHeight: Height | number,
  ): Promise<ChannelHandshakeProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getPacketProof(
    _packet: Packet,
    _headerHeight: Height | number,
  ): Promise<DataProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getAckProof(
    _originalPacket: Packet,
    _headerHeight: Height | number,
  ): Promise<DataProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getTimeoutProof(
    _originalPacket: Packet,
    _headerHeight: Height | number,
  ): Promise<DataProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getPacketProofV2(
    packet: PacketV2,
    headerHeight: Height | number,
  ): Promise<DataProof> {
    const proofHeight = this.ensureRevisionHeight(headerHeight);
    const queryHeight = subtractBlock(proofHeight, 1n);

    const proof = await this.getRawPacketCommitmentProofV2(
      packet.sourceClient, packet.sequence, queryHeight,
    );

    return proof;
  }

  public async getAckProofV2(
    originalPacket: PacketV2,
    headerHeight: Height | number,
  ): Promise<DataProof> {
    const proofHeight = this.ensureRevisionHeight(headerHeight);
    const queryHeight = subtractBlock(proofHeight, 1n);

    const proof = await this.getRawPacketAcknowledgementProofV2(
      originalPacket.destinationClient, originalPacket.sequence, queryHeight,
    );
    return proof;
  }

  public async getTimeoutProofV2(
    originalPacket: PacketV2,
    headerHeight: Height | number,
  ): Promise<DataProof> {
    const proofHeight = this.ensureRevisionHeight(headerHeight);
    const queryHeight = subtractBlock(proofHeight, 1n);

    const proof = await this.getRawReceiptProofV2(
      originalPacket.destinationClient, originalPacket.sequence, queryHeight,
    );
    return proof;
  }

  /*
  These are helpers to query, build data and submit a message
  Currently all prefixed with doXxx, but please look for better naming
  */

  // Updates existing client on this chain with data from src chain.
  // Returns the height that was updated to.
  //
  // If the update fails light-client trust-level verification (validator-set
  // churn between trustedHeight and the new header), this transparently
  // bisects: it submits an intermediate update at the midpoint, then retries
  // the original target. Recurses until the target succeeds or the gap
  // collapses to a single block (in which case the original error is rethrown).
  public async updateClient(
    clientId: string,
    src: BaseIbcClient,
  ): Promise<Height> {
    const {
      latestHeight,
    } = await this.getLatestClientState(clientId, src.clientType);
    const trustedHeight = toIntHeight(latestHeight);
    const finalHeight = await this.updateClientBisect(clientId, src, trustedHeight);
    return src.revisionHeight(finalHeight);
  }

  private async updateClientBisect(
    clientId: string,
    src: BaseIbcClient,
    trustedHeight: number,
    targetHeight?: number,
  ): Promise<number> {
    let attempted: number;
    let submit: () => Promise<unknown>;
    if (isTendermint(src)) {
      const header = await src.buildHeader(trustedHeight, targetHeight);
      attempted = Number(header.signedHeader?.header?.height ?? 0);
      submit = () => this.updateTendermintClient(clientId, header);
    }
    else if (isGno(src)) {
      const header = await src.buildHeader(trustedHeight, targetHeight);
      attempted = Number(header.signedHeader?.header?.height ?? 0);
      submit = () => this.updateGnoClient(clientId, header);
    }
    else if (isArc(src)) {
      // An update always goes to Arc's latest block: there is no target to
      // bisect towards, and a changed validator set is read from the
      // registry's state rather than trusted across.
      return Number((await this.updateArcClient(clientId, src)).revisionHeight);
    }
    else if (isEthereum(src)) {
      // Sync committee updates have no trust level to bisect over: buildHeader
      // already returns every update needed to reach the latest finality.
      const trusted = await this.getRenderedEthereumConsensusState(clientId, src.revisionHeight(trustedHeight));
      const updates = await src.buildHeader(trustedHeight, targetHeight, trusted.next_sync_committee_known);
      if (updates.length > 0) {
        await this.updateEthereumClient(clientId, updates);
      }
      return updates.length > 0 ? Number(updates[updates.length - 1].finalizedSlot) : trustedHeight;
    }
    else {
      throw new Error(`Unsupported client type for updateClient: ${src.clientType}`);
    }
    try {
      await submit();
      return attempted;
    }
    catch (err) {
      if (!isTrustVerifyError(err)) {
        throw err;
      }
      if (attempted - trustedHeight <= 1) {
        throw Error(`updateClient bisection exhausted at gap=1, height ${attempted} from trusted ${trustedHeight}: ${err.message}`);
      }
      const midHeight = Math.floor((trustedHeight + attempted) / 2);
      this.logger.info(
        `updateClient ${clientId}: trust verification failed at height ${attempted} from trusted ${trustedHeight}; bisecting at ${midHeight}`,
      );
      const intermediate = await this.updateClientBisect(clientId, src, trustedHeight, midHeight);
      return this.updateClientBisect(clientId, src, intermediate, attempted);
    }
  }

  public async createTendermintClient(
    clientState: TendermintClientState,
    consensusState: TendermintConsensusState,
  ): Promise<CreateClientResult> {
    const rundotgno = createClientTemplate({
      chainID: validateIbcIdentifier(clientState.chainId, "chainId"),
      revisionNumber: clientState.latestHeight?.revisionNumber.toString() ?? "0",
      revisionHeight: clientState.latestHeight?.revisionHeight.toString() ?? "0",
      unbondingPeriod: `time.Second * ${clientState.unbondingPeriod?.seconds.toString() ?? "0"}`,
      trustingPeriod: `time.Second * ${clientState.trustingPeriod?.seconds.toString() ?? "0"}`,
      maxClockDrift: `time.Second * ${clientState.maxClockDrift?.seconds.toString() ?? "0"}`,
      appHash: toHex(consensusState.root?.hash ?? new Uint8Array()),
      nextValHash: toHex(consensusState.nextValidatorsHash ?? new Uint8Array()),
      timestampSec: consensusState.timestamp?.seconds.toString() ?? "0",
      timestampNanos: consensusState.timestamp?.nanos.toString() ?? "0",
    });
    this.logger.verbose("Create Tendermint client");
    const memFile = MemFile.fromPartial({
      name: "run.gno",
      body: rundotgno,
    });
    const memPackage = MemPackage.fromPartial({
      files: [memFile],
      name: "main",
      path: "",
    });

    const result = await this.sign.executePackage(memPackage, TransactionEndpoint.BROADCAST_TX_COMMIT, new Map(), (new Map()).set("ugnot", GNO_DEFAULT_DEPOSIT),
      {
        gas_wanted: BigInt(Math.floor(GNO_GAS_CREATE_CLIENT * this.gasAdjustment)),
        gas_fee: Math.floor(GNO_GAS_CREATE_CLIENT * this.gasAdjustment * 4 / 100) + "ugnot",
      });

    if (result.deliver_tx.ResponseBase.Error) {
      throw new Error(`Failed to create Tendermint client: ${result.deliver_tx.ResponseBase.Error}`);
    }
    const clientId = atob(result.deliver_tx.ResponseBase.Data);

    return {
      events: [],
      transactionHash: Buffer.from(fromBase64(result.hash)).toString("hex").toUpperCase(),
      height: Number(result.height),
      clientId,
    };
  }

  public async createGnoClient(
    _clientState: ibc.lightclients.gno.v1.gno.ClientState,
    _consensusState: ibc.lightclients.gno.v1.gno.ConsensusState,
  ): Promise<CreateClientResult> {
    throw new Error("Gno LC on Gno not implemented.");
  }

  public async updateTendermintClient(
    clientId: string,
    header: TendermintHeader,
  ): Promise<MsgResult> {
    this.logger.verbose(`Update Tendermint client ${clientId}`);
    const rundotgno = updateClientTemplate({
      clientId: validateIbcIdentifier(clientId, "clientId"),
      openBr: "{",
      closeBr: "}",
      chainID: validateIbcIdentifier(header.signedHeader.header.chainId, "chainId"),
      appVersion: header.signedHeader.header.version.app.toString(),
      appHash: toHex(header.signedHeader.header.appHash ?? new Uint8Array()),
      revisionNumber: parseRevisionNumber(header.signedHeader.header.chainId).toString(),
      revisionHeight: header.signedHeader.header.height.toString(),
      timeSec: header.signedHeader.header.time.seconds.toString(),
      timeNanos: header.signedHeader.header.time.nanos.toString(),
      blockHash: toHex(header.signedHeader.header.lastBlockId?.hash ?? new Uint8Array()),
      partSetTotal: header.signedHeader.header.lastBlockId?.partSetHeader?.total.toString() ?? "0",
      partSetHash: toHex(header.signedHeader.header.lastBlockId?.partSetHeader?.hash ?? new Uint8Array()),
      consensusHash: toHex(header.signedHeader.header.consensusHash ?? new Uint8Array()),
      lastCommitHash: toHex(header.signedHeader.header.lastCommitHash ?? new Uint8Array()),
      lastResultsHash: toHex(header.signedHeader.header.lastResultsHash ?? new Uint8Array()),
      evidenceHash: toHex(header.signedHeader.header.evidenceHash ?? new Uint8Array()),
      dataHash: toHex(header.signedHeader.header.dataHash ?? new Uint8Array()),
      validatorsHash: toHex(header.signedHeader.header.validatorsHash ?? new Uint8Array()),
      nextValidatorsHash: toHex(header.signedHeader.header.nextValidatorsHash ?? new Uint8Array()),
      proposerAddress: toHex(header.signedHeader.header.proposerAddress),
      validators: header.validatorSet.validators.map(val => ({
        address: toHex(val.address),
        pubKey: toHex(val.pubKey.ed25519 ?? val.pubKey.secp256k1 ?? new Uint8Array()),
        votingPower: val.votingPower.toString(),
      })),
      proposerPubKey: toHex(header.validatorSet.validators.find(v => toHex(v.address) === toHex(header.signedHeader.header.proposerAddress))?.pubKey.ed25519 ?? new Uint8Array()),
      proposerVotingPower: header.validatorSet.validators.find(v => toHex(v.address) === toHex(header.signedHeader.header.proposerAddress))?.votingPower.toString() ?? "0",
      trustedRevisionNumber: header.trustedHeight.revisionNumber.toString(),
      trustedRevisionHeight: header.trustedHeight.revisionHeight.toString(),
      trustedValidators: header.trustedValidators.validators.map(val => ({
        address: toHex(val.address),
        pubKey: toHex(val.pubKey.ed25519 ?? val.pubKey.secp256k1 ?? new Uint8Array()),
        votingPower: val.votingPower.toString(),
      })),
      trustedProposerAddress: toHex(header.trustedValidators.proposer?.address ?? new Uint8Array()),
      trustedProposerPubKey: toHex(header.trustedValidators.proposer?.pubKey.ed25519 ?? header.trustedValidators.proposer?.pubKey.secp256k1 ?? new Uint8Array()),
      trustedProposerVotingPower: header.trustedValidators.proposer?.votingPower.toString() ?? "0",
      commitHeight: header.signedHeader.commit.height.toString(),
      commitRound: header.signedHeader.commit.round.toString(),
      commitBlockIdHash: toHex(header.signedHeader.commit.blockId?.hash ?? new Uint8Array()),
      commitPartSetTotal: header.signedHeader.commit.blockId?.partSetHeader?.total.toString() ?? "0",
      commitPartSetHash: toHex(header.signedHeader.commit.blockId?.partSetHeader?.hash ?? new Uint8Array()),
      commitSignatures: header.signedHeader.commit.signatures.map(sig => ({
        validatorAddress: toHex(sig.validatorAddress),
        signature: toHex(sig.signature),
        timestampSeconds: sig.timestamp ? sig.timestamp.seconds.toString() : "0",
        timestampNanos: sig.timestamp ? sig.timestamp.nanos.toString() : "0",
        blockIdFlag: sig.blockIdFlag,
      })),
    });
    this.logger.verbose("Update Tendermint client");
    const memFile = MemFile.fromPartial({
      name: "run.gno",
      body: rundotgno,
    });
    const memPackage = MemPackage.fromPartial({
      files: [memFile],
      name: "main",
      path: "",
    });
    const result = await this.sign.executePackage(memPackage, TransactionEndpoint.BROADCAST_TX_COMMIT, new Map(), (new Map()).set("ugnot", GNO_DEFAULT_DEPOSIT),
      {
        gas_wanted: BigInt(Math.floor(GNO_GAS_UPDATE_CLIENT * this.gasAdjustment)),
        gas_fee: Math.floor(GNO_GAS_UPDATE_CLIENT * this.gasAdjustment * 4 / 100) + "ugnot",
      });

    if (result.deliver_tx.ResponseBase.Error) {
      throw new Error(`Failed to update Tendermint client: ${result.deliver_tx.ResponseBase.Error.value}`);
    }
    return {
      events: [],
      transactionHash: Buffer.from(fromBase64(result.hash)).toString("hex").toUpperCase(),
      height: Number(result.height),
    };
  }

  public async updateGnoClient(
    _clientId: string,
    _header: ibc.lightclients.gno.v1.gno.Header,
  ): Promise<MsgResult> {
    throw new Error("Gno LC on Gno not implemented.");
  }

  public async createEthereumClient(
    clientState: EthereumClientState,
    consensusState: EthereumConsensusState,
  ): Promise<CreateClientResult> {
    this.logger.verbose("Create Ethereum client");
    const memPackage = MemPackage.fromPartial({
      files: [
        MemFile.fromPartial({
          name: "run.gno",
          body: createEthereumClientScript(clientState, consensusState),
        }),
      ],
      name: "main",
      path: "",
    });
    const result = await this.sign.executePackage(memPackage, TransactionEndpoint.BROADCAST_TX_COMMIT, new Map(), (new Map()).set("ugnot", GNO_DEFAULT_DEPOSIT),
      {
        gas_wanted: BigInt(Math.floor(GNO_GAS_CREATE_CLIENT * this.gasAdjustment)),
        gas_fee: Math.floor(GNO_GAS_CREATE_CLIENT * this.gasAdjustment * 4 / 100) + "ugnot",
      });
    if (result.deliver_tx.ResponseBase.Error) {
      throw new Error(`Failed to create Ethereum client: ${result.deliver_tx.ResponseBase.Error.value}`);
    }
    return {
      events: [],
      transactionHash: Buffer.from(fromBase64(result.hash)).toString("hex").toUpperCase(),
      height: Number(result.height),
      clientId: atob(result.deliver_tx.ResponseBase.Data),
    };
  }

  // Applies the updates in order, one transaction each: the client accepts an
  // update only once this chain's block time has reached its signature slot.
  public async updateEthereumClient(
    clientId: string,
    updates: EthereumLightClientHeader,
  ): Promise<MsgResult> {
    if (updates.length === 0) {
      throw new Error("Must submit at least 1 update");
    }
    let result: MsgResult;
    for (const update of updates) {
      await this.waitForTime(update.signatureTime);
      this.logger.verbose(`Update Ethereum client ${clientId} from slot ${update.trustedSlot} to ${update.finalizedSlot}`);
      result = await this.callEthRelay("update Ethereum client", GNO_GAS_ETH_UPDATE_CLIENT, [
        {
          func: "UpdateClient",
          args: [validateIbcIdentifier(clientId, "clientId"), toBase64(update.message)],
        },
      ]);
    }
    return result;
  }

  /**
   * Creates an Arc client from a wire creation message
   * (ArcIbcClient.buildCreation) through ethrelay.CreateArcClient.
   */
  public async createArcClient(creation: Uint8Array): Promise<CreateClientResult> {
    this.logger.verbose("Create Arc client");
    const result = await this.callEthRelay("create Arc client", GNO_GAS_ARC_CREATE_CLIENT, [
      {
        func: "CreateArcClient",
        args: [toBase64(creation)],
      },
    ]);
    return {
      events: [],
      transactionHash: result.transactionHash,
      height: result.height,
      clientId: createdClientId(result.data),
    };
  }

  /**
   * Updates the Arc client clientId to Arc's latest block B, through
   * ethrelay.UpdateArcClient, and returns B's height. The snapshot of B also
   * proves the router commitments at paths: Arc serves proofs of its latest
   * state only, so the proofs of a delivery are read with the update, and
   * src serves them at B afterwards (getPacketProofV2 and the like).
   */
  public async updateArcClient(clientId: string, src: ArcIbcClient, paths: readonly Uint8Array[] = []): Promise<Height> {
    const id = validateIbcIdentifier(clientId, "clientId");
    const trusted = await this.getRenderedArcConsensusState(id);
    const trustedHeight = BigInt(trusted.height.revision_height);
    const registryRoot = fromBase64(trusted.registry_storage_root);
    let snapshot = await src.latestSnapshot(registryRoot, paths);
    // A header proves a block past the trusted one, certified by its child.
    for (let waited = 0; snapshot.number <= trustedHeight; waited++) {
      if (waited >= ARC_UPDATE_WAIT_BLOCKS) {
        throw new Error(`Arc's latest block ${snapshot.number} is not past ${id}'s trusted height ${trustedHeight}: retry later`);
      }
      await src.waitOneBlock();
      snapshot = await src.latestSnapshot(registryRoot, paths);
    }
    const header = await src.updateHeader(trustedHeight, snapshot);
    this.logger.verbose(`Update Arc client ${id} from block ${trustedHeight} to ${snapshot.number}${snapshot.setIncluded ? ", reading the validator set" : ""}`);
    await this.callEthRelay("update Arc client", snapshot.setIncluded ? GNO_GAS_ARC_UPDATE_CLIENT_WITH_SET : GNO_GAS_ARC_UPDATE_CLIENT, [
      {
        func: "UpdateArcClient",
        args: [id, toBase64(header)],
      },
    ]);
    return src.revisionHeight(Number(snapshot.number));
  }

  // Waits until this chain's latest block time reaches unixSeconds.
  private async waitForTime(unixSeconds: bigint): Promise<void> {
    while (BigInt(Math.floor((await this.currentTime()).getTime() / 1000)) < unixSeconds) {
      await sleep(2000);
    }
  }

  // Sends MsgCalls to gno.land/r/aib/ibc/ethrelay in one transaction.
  private async callEthRelay(what: string, gasPerCall: number, calls: {
    func: string
    args: string[]
  }[]): Promise<MsgResult & {
    data: string
  }> {
    const caller = await this.sign.getAddress();
    const messages = calls.map(({
      func, args,
    }) => ({
      type_url: MsgEndpoint.MSG_CALL,
      value: MsgCall.encode({
        caller,
        send: fundsToCoins(new Map()),
        max_deposit: fundsToCoins((new Map()).set("ugnot", GNO_ETH_RELAY_MAX_DEPOSIT)),
        pkg_path: ETH_RELAY_REALM,
        func,
        args,
      }).finish(),
    }));
    const gas = gasPerCall * this.gasAdjustment * calls.length;
    const tx: Tx = {
      messages,
      fee: {
        gas_wanted: BigInt(Math.floor(gas)),
        gas_fee: Math.floor(gas * 4 / 100) + "ugnot",
      },
      memo: "",
      signatures: [],
    };
    const signedTx: Tx = await this.sign.signTransaction(tx, decodeTxMessages);
    const result = await this.sign.sendTransaction(signedTx, TransactionEndpoint.BROADCAST_TX_COMMIT);
    if (result.deliver_tx.ResponseBase.Error) {
      throw new Error(`Failed to ${what}: ${result.deliver_tx.ResponseBase.Error.value ?? result.deliver_tx.ResponseBase.Log}`);
    }
    const data = result.deliver_tx.ResponseBase.Data;
    return {
      events: [],
      transactionHash: Buffer.from(fromBase64(result.hash)).toString("hex").toUpperCase(),
      height: Number(result.height),
      data: data ? Buffer.from(fromBase64(data)).toString("utf-8") : "",
    };
  }

  // Packets on an Ethereum or Arc client go to ethrelay with their storage
  // proofs, which those chains hand out wire-encoded.
  private async relayEthPackets(
    what: string,
    func: "RecvPacket" | "Acknowledgement" | "Timeout",
    gasPerCall: number,
    packets: readonly PacketV2[],
    proofs: readonly Uint8Array[],
    proofHeight: Height | undefined,
    acks?: readonly Uint8Array[],
  ): Promise<MsgResult> {
    const proofSlot = proofHeight?.revisionHeight ?? 0n;
    return this.callEthRelay(what, gasPerCall, packets.map((packet, i) => {
      const wirePacket: WirePacket = {
        sequence: packet.sequence,
        sourceClient: validateIbcIdentifier(packet.sourceClient, "sourceClient"),
        destinationClient: validateIbcIdentifier(packet.destinationClient, "destinationClient"),
        timeoutTimestamp: packet.timeoutTimestamp,
        payloads: packet.payloads.map(p => ({
          sourcePort: validateIbcIdentifier(p.sourcePort, "sourcePort"),
          destinationPort: validateIbcIdentifier(p.destinationPort, "destinationPort"),
          version: validateIbcIdentifier(p.version, "version"),
          encoding: validateIbcIdentifier(p.encoding, "encoding"),
          value: p.value,
        })),
      };
      this.logger.verbose(`${what} #${packet.sequence} (${packet.sourceClient} -> ${packet.destinationClient})`);
      return {
        func,
        args: [toBase64(encodePacketMsg(wirePacket, proofSlot, acks ? [acks[i]] : undefined, proofs[i]))],
      };
    }));
  }

  public async connOpenInit(
    _clientId: string,
    _remoteClientId: string,
  ): Promise<CreateConnectionResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async connOpenTry(
    _myClientId: string,
    _proof: ConnectionHandshakeProof,
  ): Promise<CreateConnectionResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async connOpenAck(
    _myConnectionId: string,
    _proof: ConnectionHandshakeProof,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async connOpenConfirm(
    _myConnectionId: string,
    _proof: ConnectionHandshakeProof,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async channelOpenInit(
    _portId: string,
    _remotePortId: string,
    _ordering: Order,
    _connectionId: string,
    _version: string,
  ): Promise<CreateChannelResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async channelOpenTry(
    _portId: string,
    _remote: ChannelInfo,
    _ordering: Order,
    _connectionId: string,
    _version: string,
    _counterpartyVersion: string,
    _proof: ChannelHandshakeProof,
  ): Promise<CreateChannelResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async channelOpenAck(
    _portId: string,
    _channelId: string,
    _counterpartyChannelId: string,
    _counterpartyVersion: string,
    _proof: ChannelHandshakeProof,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async channelOpenConfirm(
    _portId: string,
    _channelId: string,
    _proof: ChannelHandshakeProof,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getChannelV1Type(_portId: string, _channelId: string): Promise<Order> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public receivePacket(
    _packet: Packet,
    _proofCommitment: Uint8Array,
    _proofHeight?: Height,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async receivePackets(
    _packets: readonly Packet[],
    _proofCommitments: readonly Uint8Array[],
    _proofHeight?: Height,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public receivePacketV2(
    packet: PacketV2,
    proofCommitment: Uint8Array,
    proofHeight?: Height,
  ): Promise<MsgResult> {
    return this.receivePacketsV2([packet], [proofCommitment], proofHeight);
  }

  public async receivePacketsV2(
    packets: readonly PacketV2[],
    proofCommitments: readonly Uint8Array[],
    proofHeight?: Height,
  ): Promise<MsgResult> {
    this.logger.verbose(`Receive ${packets.length} packets..`);
    if (packets.length !== proofCommitments.length) {
      throw new Error(
        `Have ${packets.length} packets, but ${proofCommitments.length} proofs`,
      );
    }
    if (packets.length === 0) {
      throw new Error("Must submit at least 1 packet");
    }
    if (isRouterClientId(packets[0].destinationClient)) {
      return this.relayEthPackets("receive packets", "RecvPacket", GNO_GAS_ETH_PER_RECV_PACKET, packets, proofCommitments, proofHeight);
    }
    const messages = [];
    const amount: string = fundsToCoins(new Map());
    const maxDepositAmount: string = fundsToCoins((new Map()).set("ugnot", GNO_DEFAULT_DEPOSIT));
    const caller: string = await this.sign.getAddress();
    for (let i = 0; i < packets.length; i++) {
      const packet = packets[i];
      this.logger.verbose(
        `Sending packet #${packet.sequence} from ${this.chainId}:${packet.sourceClient}`,
        (packet.payloads),
      );
      const ics23 = MerkleProof.decode(proofCommitments[i]);
      const rundotgno = recvPacket({
        sequence: packet.sequence.toString(),
        sourceClient: validateIbcIdentifier(packet.sourceClient, "sourceClient"),
        destinationClient: validateIbcIdentifier(packet.destinationClient, "destinationClient"),
        timestamp: packet.timeoutTimestamp.toString(),
        payloads: packet.payloads.map(p => ({
          sourcePort: validateIbcIdentifier(p.sourcePort, "sourcePort"),
          destinationPort: validateIbcIdentifier(p.destinationPort, "destinationPort"),
          encoding: validateIbcIdentifier(p.encoding, "encoding"),
          version: validateIbcIdentifier(p.version, "version"),
          value: toHex(p.value),
        })),
        commitmentProof: ProofHelper(ics23),
        proofRevision: proofHeight?.revisionNumber.toString() ?? "0",
        proofHeight: proofHeight?.revisionHeight.toString() ?? "0",
      });
      const memFile = MemFile.fromPartial({
        name: "run.gno",
        body: rundotgno,
      });

      const memPackage = MemPackage.fromPartial({
        files: [memFile],
        name: "main",
        path: "",
      });
      const runMsg: MsgRun = {
        caller,
        send: amount,
        package: memPackage,
        max_deposit: maxDepositAmount,
      };
      messages.push(
        {
          type_url: MsgEndpoint.MSG_RUN,
          value: MsgRun.encode(runMsg).finish(),
        },
      );
    }
    const txFee: TxFee = {
      gas_wanted: BigInt(Math.floor(GNO_GAS_PER_RECV_PACKET * this.gasAdjustment)) * BigInt(packets.length),
      gas_fee: Math.floor(GNO_GAS_PER_RECV_PACKET * this.gasAdjustment * packets.length * 4 / 100) + "ugnot",
    };

    const tx: Tx = {
      messages: messages,
      fee: txFee,
      memo: "",
      signatures: [], // No signature yet
    };

    const signedTx: Tx = await this.sign.signTransaction(tx, decodeTxMessages);
    const result = await this.sign.sendTransaction(signedTx, TransactionEndpoint.BROADCAST_TX_COMMIT);
    if (result.deliver_tx.ResponseBase.Error) {
      throw new Error(`Failed to receive packets: ${result.deliver_tx.ResponseBase.Error}`);
    }
    return {
      events: [],
      transactionHash: Buffer.from(fromBase64(result.hash)).toString("hex").toUpperCase(),
      height: Number(result.height),
    };
  }

  public acknowledgePacket(
    _ack: Ack,
    _proofAcked: Uint8Array,
    _proofHeight?: Height,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async acknowledgePackets(
    _acks: readonly Ack[],
    _proofAckeds: readonly Uint8Array[],
    _proofHeight?: Height,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public acknowledgePacketV2(
    ack: AckV2,
    proofAcked: Uint8Array,
    proofHeight?: Height,
  ): Promise<MsgResult> {
    return this.acknowledgePacketsV2([ack], [proofAcked], proofHeight);
  }

  public async acknowledgePacketsV2(
    acks: readonly AckV2[],
    proofAckeds: readonly Uint8Array[],
    proofHeight?: Height,
  ): Promise<MsgResult> {
    if (acks.length !== proofAckeds.length) {
      throw new Error(
        `Have ${acks.length} acks, but ${proofAckeds.length} proofs`,
      );
    }
    if (acks.length === 0) {
      throw new Error("Must submit at least 1 ack");
    }
    if (isRouterClientId(acks[0].originalPacket.sourceClient)) {
      // An Ethereum or Arc chain hands out the app acknowledgement itself.
      return this.relayEthPackets("acknowledge packets", "Acknowledgement", GNO_GAS_ETH_PER_ACK,
        acks.map(a => a.originalPacket), proofAckeds, proofHeight, acks.map(a => a.acknowledgement));
    }
    const messages = [];
    const amount: string = fundsToCoins(new Map());
    const maxDepositAmount: string = fundsToCoins((new Map()).set("ugnot", GNO_DEFAULT_DEPOSIT));
    const caller: string = await this.sign.getAddress();
    for (let i = 0; i < acks.length; i++) {
      const ics23 = MerkleProof.decode(proofAckeds[i]);
      const rundotgno = acknowledgement({
        sequence: acks[i].originalPacket.sequence.toString(),
        sourceClient: validateIbcIdentifier(acks[i].originalPacket.sourceClient, "sourceClient"),
        destinationClient: validateIbcIdentifier(acks[i].originalPacket.destinationClient, "destinationClient"),
        timestamp: acks[i].originalPacket.timeoutTimestamp.toString(),
        payloads: acks[i].originalPacket.payloads.map(p => ({
          sourcePort: validateIbcIdentifier(p.sourcePort, "sourcePort"),
          destinationPort: validateIbcIdentifier(p.destinationPort, "destinationPort"),
          encoding: validateIbcIdentifier(p.encoding, "encoding"),
          version: validateIbcIdentifier(p.version, "version"),
          value: toHex(p.value),
        })),
        appAcknowledgement: toHex(acks[i].acknowledgement).length >= 4 ? toHex(acks[i].acknowledgement).substring(4) : toHex(acks[i].acknowledgement),
        commitmentProof: ProofHelper(ics23),
        proofRevision: proofHeight?.revisionNumber.toString() ?? "0",
        proofHeight: proofHeight?.revisionHeight.toString() ?? "0",
      });
      this.logger.verbose("Send Acknowledgement:" + acks[i].originalPacket.sequence.toString());
      const memFile = MemFile.fromPartial({
        name: "run.gno",
        body: rundotgno,
      });
      const memPackage = MemPackage.fromPartial({
        files: [memFile],
        name: "main",
        path: "",
      });
      const runMsg: MsgRun = {
        caller,
        send: amount,
        package: memPackage,
        max_deposit: maxDepositAmount,
      };
      messages.push(
        {
          type_url: MsgEndpoint.MSG_RUN,
          value: MsgRun.encode(runMsg).finish(),
        },
      );
    }
    const txFee: TxFee = {
      gas_wanted: BigInt(Math.floor(GNO_GAS_PER_ACK * this.gasAdjustment)) * BigInt(acks.length),
      gas_fee: Math.floor(GNO_GAS_PER_ACK * this.gasAdjustment * acks.length * 4 / 100) + "ugnot",
    };

    const tx: Tx = {
      messages: messages,
      fee: txFee,
      memo: "",
      signatures: [], // No signature yet
    };

    const signedTx: Tx = await this.sign.signTransaction(tx, decodeTxMessages);
    const result = await this.sign.sendTransaction(signedTx, TransactionEndpoint.BROADCAST_TX_COMMIT);

    if (result.deliver_tx.ResponseBase.Error) {
      throw new Error(`Failed to acknowledge packets: ${result.deliver_tx.ResponseBase.Error}`);
    }

    return {
      events: [],
      transactionHash: Buffer.from(fromBase64(result.hash)).toString("hex").toUpperCase(),
      height: Number(result.height),
    };
  }

  public timeoutPacket(
    _packet: Packet,
    _proofUnreceived: Uint8Array,
    _nextSequenceRecv: bigint,
    _proofHeight: Height,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async timeoutPackets(
    _packets: Packet[],
    _proofsUnreceived: Uint8Array[],
    _nextSequenceRecv: bigint[],
    _proofHeight: Height,
  ): Promise<MsgResult> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public timeoutPacketV2(
    packet: PacketV2,
    proofUnreceived: Uint8Array,
    proofHeight: Height,
  ): Promise<MsgResult> {
    return this.timeoutPacketsV2(
      [packet], [proofUnreceived], proofHeight,
    );
  }

  public async timeoutPacketsV2(
    packets: PacketV2[],
    proofsUnreceived: Uint8Array[],
    proofHeight: Height,
  ): Promise<MsgResult> {
    if (packets.length !== proofsUnreceived.length) {
      throw new Error(
        `Have ${packets.length} packets, but ${proofsUnreceived.length} proofs`,
      );
    }
    if (packets.length === 0) {
      throw new Error("Must submit at least 1 packet");
    }
    if (isRouterClientId(packets[0].sourceClient)) {
      return this.relayEthPackets("timeout packets", "Timeout", GNO_GAS_ETH_PER_TIMEOUT, packets, proofsUnreceived, proofHeight);
    }
    const messages = [];
    const amount: string = fundsToCoins(new Map());
    const maxDepositAmount: string = fundsToCoins((new Map()).set("ugnot", GNO_DEFAULT_DEPOSIT));
    const caller: string = await this.sign.getAddress();
    for (let i = 0; i < packets.length; i++) {
      const ics23 = MerkleProof.decode(proofsUnreceived[i]);
      const rundotgno = timeout({
        sequence: packets[i].sequence.toString(),
        sourceClient: validateIbcIdentifier(packets[i].sourceClient, "sourceClient"),
        destinationClient: validateIbcIdentifier(packets[i].destinationClient, "destinationClient"),
        timestamp: packets[i].timeoutTimestamp.toString(),
        payloads: packets[i].payloads.map(p => ({
          sourcePort: validateIbcIdentifier(p.sourcePort, "sourcePort"),
          destinationPort: validateIbcIdentifier(p.destinationPort, "destinationPort"),
          encoding: validateIbcIdentifier(p.encoding, "encoding"),
          version: validateIbcIdentifier(p.version, "version"),
          value: toHex(p.value),
        })),
        commitmentProof: ProofHelper(ics23),
        proofRevision: proofHeight?.revisionNumber.toString() ?? "0",
        proofHeight: proofHeight?.revisionHeight.toString() ?? "0",
      });
      this.logger.verbose("Send Timeout " + packets[i].sequence.toString());
      const memFile = MemFile.fromPartial({
        name: "run.gno",
        body: rundotgno,
      });
      const memPackage = MemPackage.fromPartial({
        files: [memFile],
        name: "main",
        path: "",
      });
      const runMsg: MsgRun = {
        caller,
        send: amount,
        package: memPackage,
        max_deposit: maxDepositAmount,
      };
      messages.push(
        {
          type_url: MsgEndpoint.MSG_RUN,
          value: MsgRun.encode(runMsg).finish(),
        },
      );
    }
    const txFee: TxFee = {
      gas_wanted: BigInt(Math.floor(GNO_GAS_PER_TIMEOUT * this.gasAdjustment)) * BigInt(packets.length),
      gas_fee: Math.floor(GNO_GAS_PER_TIMEOUT * this.gasAdjustment * packets.length * 4 / 100) + "ugnot",
    };

    const tx: Tx = {
      messages: messages,
      fee: txFee,
      memo: "",
      signatures: [], // No signature yet
    };

    const signedTx: Tx = await this.sign.signTransaction(tx, decodeTxMessages);
    const result = await this.sign.sendTransaction(signedTx, TransactionEndpoint.BROADCAST_TX_COMMIT);

    if (result.deliver_tx.ResponseBase.Error) {
      throw new Error(`Failed to timeout packets: ${result.deliver_tx.ResponseBase.Error}`);
    }

    return {
      events: [],
      transactionHash: Buffer.from(fromBase64(result.hash)).toString("hex").toUpperCase(),
      height: Number(result.height),
    };
  }

  public async queryRawProof(store: string, queryKey: Uint8Array, proofHeight: number): Promise<ProvenQuery> {
    const {
      key, value, height, proof, responseBase,
    } = await this.tm.abciQuery({
      path: `.store/${store}/key`,
      data: queryKey,
      height: proofHeight,
      prove: true,
    });

    if (responseBase.error) {
      throw new Error(`Query failed with (${responseBase.error["@type"]}): ${responseBase.error.value}`);
    }

    if (!arrayContentEquals(queryKey, key)) {
      throw new Error(`Response key ${toHex(key)} doesn't match query key ${toHex(queryKey)}`);
    }

    if (!height) {
      throw new Error("No query height returned");
    }
    if (!proof || proof.ops.length !== 2) {
      throw new Error(`Expected 2 proof ops, got ${proof?.ops.length ?? 0}. Are you using stargate?`);
    }

    // we don't need the results, but we can ensure the data is the proper format.
    // The gno chain's commitment store is a B+tree (ics23:bptree), not IAVL (ics23:iavl).
    checkAndParseOp(proof.ops[0], "ics23:bptree", key);
    checkAndParseOp(proof.ops[1], "ics23:simple", toAscii(store));

    return {
      key: key,
      value: value,
      height: height,
      // need to clone this: readonly input / writeable output
      proof: {
        ops: [...proof.ops],
      },
    };
  }

  public async registerCounterParty(clientId: string, counterpartyClientId: string, merklePrefix: Uint8Array, _merklePathPrefix?: Uint8Array): Promise<MsgResult> {
    this.logger.verbose(
      `Register Counterparty : ${counterpartyClientId} => ${clientId}`,
    );

    const rundotgno = isRouterClientId(clientId)
      ? registerEthereumCounterpartyScript(validateIbcIdentifier(clientId.trim(), "clientId"), validateIbcIdentifier(counterpartyClientId.trim(), "counterpartyClientId"))
      : registerCounterParty({
        clientId: validateIbcIdentifier(clientId.trim(), "clientId"),
        counterpartyClientId: validateIbcIdentifier(counterpartyClientId.trim(), "counterpartyClientId"),
        iavlStoreKey: toHex(merklePrefix),
        storeKey: "",
      });
    const memFile = MemFile.fromPartial({
      name: "run.gno",
      body: rundotgno,
    });
    const memPackage = MemPackage.fromPartial({
      files: [memFile],
      name: "main",
      path: "",
    });

    const result = await this.sign.executePackage(memPackage, TransactionEndpoint.BROADCAST_TX_COMMIT, new Map(), (new Map()).set("ugnot", GNO_DEFAULT_DEPOSIT),
      {
        gas_wanted: BigInt(Math.floor(GNO_GAS_REGISTER_COUNTERPARTY * this.gasAdjustment)),
        gas_fee: Math.floor(GNO_GAS_REGISTER_COUNTERPARTY * this.gasAdjustment * 4 / 100) + "ugnot",
      });

    if (result.deliver_tx.ResponseBase.Error) {
      throw new Error(`Failed to register counterparty: ${result.deliver_tx.ResponseBase.Error}`);
    }
    return {
      events: [],
      transactionHash: Buffer.from(fromBase64(result.hash)).toString("hex").toUpperCase(),
      height: Number(result.height),
    };
  }

  /*
  public async getTendermintConsensusState(clientId: string, consensusHeight: Height, proofHeight: Height): Promise<{
    consensusState: ConsensusState
    proof: Uint8Array
  }> {
    const state = await this.getRawConsensusStateProof(clientId, consensusHeight, proofHeight);
    if (!state.data) {
      throw new Error(`No consensus state found for client ${clientId} at height ${consensusHeight}`);
    }
    return {
      consensusState: ConsensusState.decode(state.data.value),
      proof: state.proof,
    };
  }

  public async getTendermintClientState(clientId: string, proofHeight: Height): Promise<{
    clientState: ClientState
    proof: Uint8Array
  }> {
    const state = await this.getRawClientStateProof(clientId, proofHeight);
    if (!state.data) {
      throw new Error(`No proven client state found for client ${clientId} at height ${proofHeight}`);
    }
    return {
      clientState: ClientState.decode(state.data.value),
      proof: state.proof,
    };
  }
  */

  public async getRawChannelProof(_portId: string, _channelId: string, _proofHeight: Height): Promise<DataProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getRawReceiptProof(_portId: string, _channelId: string, _sequence: bigint, _proofHeight: Height): Promise<DataProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getRawReceiptProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    const buf = Buffer.allocUnsafe(8);
    buf.writeBigUint64BE(sequence);
    const seq = Uint8Array.from(buf);
    const sep = fromHex("02");
    const key = mergeUint8Arrays(toAscii(
      `/pv/vm:gno.land/r/aib/ibc/core:${clientId}`), sep, seq,
    );
    const proven = await this.queryRawProof(
      "main", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);
    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawPacketCommitmentProof(_portId: string, _channelId: string, _sequence: bigint, _proofHeight: Height): Promise<DataProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getRawPacketCommitmentProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    const buf = Buffer.allocUnsafe(8);
    buf.writeBigUint64BE(sequence);
    const seq = Uint8Array.from(buf);
    const sep = fromHex("01");
    const key = mergeUint8Arrays(toAscii(
      `/pv/vm:gno.land/r/aib/ibc/core:${clientId}`), sep, seq,
    );
    const proven = await this.queryRawProof(
      "main", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);
    this.logger.debug(proven);
    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawPacketAcknowledgementProof(_portId: string, _channelId: string, _sequence: bigint, _proofHeight: Height): Promise<DataProof> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async getRawPacketAcknowledgementProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    const buf = Buffer.allocUnsafe(8);
    buf.writeBigUint64BE(sequence);
    const seq = Uint8Array.from(buf);
    const sep = fromHex("03");
    const key = mergeUint8Arrays(toAscii(
      `/pv/vm:gno.land/r/aib/ibc/core:${clientId}`), sep, seq,
    );
    const proven = await this.queryRawProof(
      "main", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);

    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawClientStateProof(clientId: string, proofHeight: Height): Promise<FullProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = `clients/${clientId}/clientState`;
    const proven = await this.queryRawProof(
      "ibc", toAscii(key), Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);

    return {
      data: Any.decode(proven.value),
      proof,
      proofHeight,
    };
  }

  public async getRawConsensusStateProof(clientId: string, consensusHeight: Height, proofHeight: Height): Promise<FullProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const height = heightQueryString(consensusHeight);
    const key = `clients/${clientId}/consensusStates/${height}`;
    const proven = await this.queryRawProof(
      "ibc", toAscii(key), Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);

    return {
      data: Any.decode(proven.value),
      proof,
      proofHeight,
    };
  }

  public async getRawConnectionProof(connectionId: string, proofHeight: Height): Promise<FullProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = `connections/${connectionId}`;
    const proven = await this.queryRawProof(
      "ibc", toAscii(key), Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);

    return {
      data: Any.decode(proven.value),
      proof,
      proofHeight,
    };
  }

  public async getNextSequenceRecv(_portId: string, _channelId: string): Promise<bigint> {
    throw new Error("Ibc v1 is not supported on Gno clients yet.");
  }

  public async getConnection(_connectionId: string): Promise<Partial<QueryConnectionResponse>> {
    throw new Error("Ibc v1 is not supported on Gno clients yet.");
  }

  public async getCounterparty(clientId: string): Promise<string> {
    const clientState = await this.tm.abciQuery({
      path: "vm/qrender",
      data: Buffer.from(`gno.land/r/aib/ibc/core:clients/${clientId}`, "utf-8"),
    });
    this.logger.debug("Client State ABCI Query Result:", clientState);
    if (clientState.responseBase.error) {
      throw new Error(`Client state not found for client ID ${clientId}: ${clientState.responseBase.error}`);
    }
    try {
      const data = JSON.parse(Buffer.from(clientState.responseBase.data).toString("utf-8"));
      const counterparty = data.counterparty_client_id;
      return counterparty;
    }
    catch (e) {
      throw new Error(`Failed to parse client state for client ID ${clientId}: ${getErrorMessage(e)}`);
    }
  }

  public async searchTendermintBlocks(_query: string): Promise<BlockSearchResponse> {
    /*
    const search = await this.tm.blockSearchAll({
      query,
    });
    return search;
    */
    throw new Error("Block search is not supported on Gno clients yet.");
  }

  public async getTendermintBlockResults(_height: number): Promise<BlockResultsResponse> {
    /*
    const result = await this.tm.blockResults(height);
    return result;
    */
    throw new Error("Block results are not supported on Gno clients yet.");
  }

  public async searchTendermintTxs(_query: string): Promise<TxSearchResponse> {
    /*
    const search = await this.tm.txSearchAll({
      query,
    });
    return search;
    */
    throw new Error("Tx search is not supported on Gno clients yet.");
  }

  public async querySentPackets(connectionId: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<PacketWithMetadata[]> {
    const txsPackets = await this.getPacketsFromTxs(connectionId, minHeight, maxHeight);
    const eventsPackets = await this.getPacketsFromBlockEvents(connectionId, minHeight, maxHeight);
    return ([] as PacketWithMetadata[])
      .concat(...txsPackets)
      .concat(...eventsPackets);
  }

  public async querySentPacketsV2(clientId: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<PacketV2WithMetadata[]> {
    if (minHeight && minHeight > 0) {
      minHeight = Math.floor(minHeight - 2);
    }
    else {
      minHeight = 0;
    }
    if (maxHeight) {
      maxHeight = Math.floor(maxHeight + 1);
    }
    const query = maxHeight
      ? `query getEvents {
  getTransactions(where: {block_height: {gt: ${minHeight}, lt: ${maxHeight}}, success: {eq: true}, response: {
    events: {
      GnoEvent: {
         type: {eq: "send_packet"}
      }
    }
  }}) {
    block_height
    hash
    response {
      events {
        ... on GnoEvent {
          type
          attrs {
            key
            value
          }
        }
      }
    }
  }
}`
      : `query getEvents {
  getTransactions(where: {block_height: {gt: ${minHeight}}, success: {eq: true}, response: {
    events: {
      GnoEvent: {
         type: {eq: "send_packet"}
      }
    }
  }}) {
    block_height
    hash
    response {
      events {
        ... on GnoEvent {
          type
          attrs {
            key
            value
          }
        }
      }
    }
  }
}`;
    const data = await this.graphClient.request<GnoGraphQLResponse>(query);
    const packets: PacketV2WithMetadata[] = [];
    if (!data || !data.getTransactions) {
      return packets;
    }
    for (const tx of data.getTransactions) {
      const height = Number(tx.block_height);
      const sendPacketEvents = tx.response.events.filter((e: GnoEvent) => e.type === "send_packet");
      for (const e of sendPacketEvents) {
        const encodedPacketAttr = e.attrs.find((attr: GnoEventAttr) => attr.key === "encoded_packet_hex");
        const sourceClientAttr = e.attrs.find((attr: GnoEventAttr) => attr.key === "packet_source_client");
        if (!encodedPacketAttr || !sourceClientAttr) {
          continue;
        }
        const packet: PacketV2WithMetadata = {
          height,
          packet: PacketV2.decode(fromHex(encodedPacketAttr.value)),
        };
        if (sourceClientAttr.value === clientId) {
          packets.push(packet);
        }
      }
    }
    return packets;
  }

  public async queryWrittenAcks(_connectionId: string, _minHeight: number | undefined, _maxHeight: number | undefined): Promise<AckWithMetadata[]> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async queryWrittenAcksV2(clientId: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<AckV2WithMetadata[]> {
    if (minHeight && minHeight > 0) {
      minHeight = Math.floor(minHeight - 2);
    }
    else {
      minHeight = 0;
    }
    if (maxHeight) {
      maxHeight = Math.floor(maxHeight + 1);
    }
    const query = maxHeight
      ? `query getEvents {
  getTransactions(where: {block_height: {gt: ${minHeight}, lt: ${maxHeight}}, success: {eq: true}, response: {
    events: {
      GnoEvent: {
         type: {eq: "write_acknowledgement"}
      }
    }
  }}) {
    block_height
    hash
    response {
      events {
        ... on GnoEvent {
          type
          attrs {
            key
            value
          }
        }
      }
    }
  }
}`
      : `query getEvents {
  getTransactions(where: {block_height: {gt: ${minHeight}}, success: {eq: true}, response: {
    events: {
      GnoEvent: {
         type: {eq: "write_acknowledgement"}
      }
    }
  }}) {
    block_height
    hash
    response {
      events {
        ... on GnoEvent {
          type
          attrs {
            key
            value
          }
        }
      }
    }
  }
}`;
    const data = await this.graphClient.request<GnoGraphQLResponse>(query);
    const packets: AckV2WithMetadata[] = [];
    if (!data || !data.getTransactions) {
      return packets;
    }
    for (const tx of data.getTransactions) {
      const height = Number(tx.block_height);
      const writeAcknowledgementEvents = tx.response.events.filter((e: GnoEvent) => e.type === "write_acknowledgement");
      for (const e of writeAcknowledgementEvents) {
        const ackAttr = e.attrs.find((attr: GnoEventAttr) => attr.key === "encoded_acknowledgement_hex");
        const packetAttr = e.attrs.find((attr: GnoEventAttr) => attr.key === "encoded_packet_hex");
        const destClientAttr = e.attrs.find((attr: GnoEventAttr) => attr.key === "packet_dest_client");
        if (!ackAttr || !packetAttr || !destClientAttr) {
          continue;
        }
        const packet: AckV2WithMetadata = {
          height,
          txHash: toHex(fromBase64(tx.hash)).toUpperCase(),
          txEvents: [],
          acknowledgement: fromHex(ackAttr.value),
          originalPacket: PacketV2.decode(fromHex(packetAttr.value)),
        };
        if (destClientAttr.value === clientId) {
          packets.push(packet);
        }
      }
    }
    return packets;
  }

  public async queryUnreceivedPackets(_portId: string, _channelId: string, _sequences: readonly number[]): Promise<number[]> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  /**
   * Opens a list the IBC core realm renders (query is the full vm/qrender
   * data, with or without a "?"). A list of several pages is read at one
   * height, as items could otherwise shift between pages past the reads,
   * and every page must report the first one's page count. Throws on an
   * error answer or a malformed one (see render.ts): only a well-formed
   * list is one.
   */
  public async openRenderList(query: string): Promise<RenderList> {
    const sep = query.includes("?") ? "&" : "?";
    const fetchPage = async (page: number, height?: number): Promise<RenderPage> => {
      const pageQuery = `${query}${sep}limit=${RENDER_PAGE_LIMIT}&page=${page}`;
      const result = await this.tm.abciQuery({
        path: "vm/qrender",
        data: Buffer.from(pageQuery, "utf-8"),
        height,
      });
      if (result.responseBase.error) {
        throw new Error("Query: " + pageQuery + " failed. Error: " + result.responseBase.error);
      }
      return parseRenderPage(Buffer.from(result.responseBase.data).toString("utf-8"), pageQuery, page);
    };
    let first = await fetchPage(1);
    let height: number | undefined;
    if (first.total > 1) {
      height = await this.currentHeight();
      first = await fetchPage(1, height);
    }
    const pinned = first;
    return {
      first: pinned,
      page: async (page: number) => {
        if (page === 1) {
          return pinned;
        }
        const next = await fetchPage(page, height);
        if (next.total !== pinned.total) {
          throw new Error(`query ${query}: page ${page} counts ${next.total} pages, page 1 ${pinned.total}, at the same height`);
        }
        return next;
      },
    };
  }

  /** Every item of a list the IBC core realm renders: see openRenderList. */
  public async pagedAbciQuery(query: string): Promise<unknown[]> {
    const list = await this.openRenderList(query);
    const items = [...list.first.items];
    for (let page = 2; page <= list.first.total; page++) {
      items.push(...(await list.page(page)).items);
    }
    return items;
  }

  public async queryUnreceivedPacketsV2(clientId: string, sequences: readonly bigint[]): Promise<bigint[]> {
    try {
      const query = `gno.land/r/aib/ibc/core:clients/${clientId}/packet_receipts`;
      const received = renderedSequences(await this.pagedAbciQuery(query), query);
      return sequences.filter(seq => !received.has(seq));
    }
    catch (e) {
      throw new Error(`Failed to parse unreceived packets for client ID ${clientId} and sequences ${sequences}: ${getErrorMessage(e)}`);
    }
  }

  public async queryCommitments(_portId: string, _channelId: string, _sequence: bigint): Promise<Uint8Array> {
    /*
    const res = await this.query.ibc.channel.packetCommitment(
      portId, channelId, Number(sequence),
    );
    return res.commitment;
    */
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async queryCommitmentsV2(clientId: string, sequence: bigint): Promise<Uint8Array> {
    const query = `gno.land/r/aib/ibc/core:clients/${clientId}/packet_commitments`;
    const commitment = renderedCommitment(await this.pagedAbciQuery(query), sequence, query);
    if (!commitment) {
      throw new Error(`Commitment for client ID ${clientId} and sequence ${sequence} not found in data.`);
    }
    return commitment;
  }

  public async queryUnreceivedAcks(_portId: string, _channelId: string, _sequences: readonly number[]): Promise<number[]> {
    throw new Error("IBC v1 is not supported on Gno clients yet.");
  }

  public async queryUnreceivedAcksV2(clientId: string, sequences: readonly bigint[]): Promise<bigint[]> {
    try {
      const query = `gno.land/r/aib/ibc/core:clients/${clientId}/packet_commitments`;
      const committed = renderedSequences(await this.pagedAbciQuery(query), query);
      return sequences.filter(seq => committed.has(seq));
    }
    catch (e) {
      throw new Error(`Failed to parse unreceived ACKs for client ID ${clientId} and sequences ${sequences}: ${getErrorMessage(e)}`);
    }
  }

  public async buildCreateClientArgs(trustPeriodSec?: number | null): Promise<{
    clientState: ibc.lightclients.gno.v1.gno.ClientState
    consensusState: ibc.lightclients.gno.v1.gno.ConsensusState
  }> {
    const header = await this.latestHeader();
    const consensusState = buildGnoConsensusState(header);
    const unbondingPeriodSec = await this.getUnbondingPeriod();
    if (trustPeriodSec === undefined || trustPeriodSec === null) {
      trustPeriodSec = Math.floor((unbondingPeriodSec * 2) / 3);
    }
    const clientState = buildGnoClientState(
      this.chainId, unbondingPeriodSec, trustPeriodSec, this.revisionHeight(Number(header.height)),
    );
    return {
      consensusState,
      clientState,
    };
  }

  async getPacketsFromBlockEvents(connectionId: string, minHeight: number | undefined, maxHeight: number | undefined) {
    let query = `send_packet.packet_connection='${validateIbcIdentifier(connectionId, "connectionId")}'`;
    if (minHeight) {
      query = `${query} AND block.height>=${minHeight}`;
    }
    if (maxHeight) {
      query = `${query} AND block.height<=${maxHeight}`;
    }

    const search = await this.searchTendermintBlocks(query);
    const resultsNested = await Promise.all(
      search.blocks.map(async ({
        block,
      }) => {
        const height = block.header.height;
        const result = await this.getTendermintBlockResults(height);
        return parsePacketsFromBlockResult(result).map(packet => ({
          packet,
          height,
          sender: "",
        }));
      }),
    );

    return ([] as PacketWithMetadata[]).concat(...resultsNested);
  }

  async getPacketsFromTxs(connectionId: string, minHeight: number | undefined, maxHeight: number | undefined) {
    let query = `send_packet.packet_connection='${validateIbcIdentifier(connectionId, "connectionId")}'`;
    if (minHeight) {
      query = `${query} AND tx.height>=${minHeight}`;
    }
    if (maxHeight) {
      query = `${query} AND tx.height<=${maxHeight}`;
    }

    const search = await this.searchTendermintTxs(query);
    const resultsNested = search.txs.map(
      ({
        height, result,
      }): PacketWithMetadata[] =>
        parsePacketsFromTendermintEvents(result.events).map(packet => ({
          packet,
          height,
        })),
    );
    return resultsNested.flat();
  }

  async getPacketsFromBlockEventsV2(clientId: string, minHeight: number | undefined, maxHeight: number | undefined) {
    let query = `send_packet.packet_source_client='${validateIbcIdentifier(clientId, "clientId")}'`;
    if (minHeight) {
      query = `${query} AND block.height>=${minHeight}`;
    }
    if (maxHeight) {
      query = `${query} AND block.height<=${maxHeight}`;
    }

    const search = await this.searchTendermintBlocks(query);
    const resultsNested = await Promise.all(
      search.blocks.map(async ({
        block,
      }) => {
        const height = block.header.height;
        const result = await this.getTendermintBlockResults(height);
        return parsePacketsFromBlockResultV2(result).map(packet => ({
          packet,
          height,
          sender: "",
        }));
      }),
    );

    return ([] as PacketV2WithMetadata[]).concat(...resultsNested);
  }

  async getPacketsFromTxsV2(clientId: string, minHeight: number | undefined, maxHeight: number | undefined) {
    let query = `send_packet.packet_source_client='${validateIbcIdentifier(clientId, "clientId")}'`;
    if (minHeight) {
      query = `${query} AND tx.height>=${minHeight}`;
    }
    if (maxHeight) {
      query = `${query} AND tx.height<=${maxHeight}`;
    }

    const search = await this.searchTendermintTxs(query);
    const resultsNested = search.txs.map(
      ({
        height, result,
      }): PacketV2WithMetadata[] =>
        parsePacketsFromTendermintEventsV2(result.events).map(packet => ({
          packet,
          height,
        })),
    );
    return resultsNested.flat();
  }

  public disconnect(): void {
    this.tm.disconnect();
  }
}
