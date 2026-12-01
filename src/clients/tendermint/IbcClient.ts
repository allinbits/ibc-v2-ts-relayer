/* eslint-disable max-lines */
import {
  Any,
} from "@atomone/atomone-types/google/protobuf/any.js";
import {
  MsgTransfer,
} from "@atomone/atomone-types/ibc/applications/transfer/v1/tx.js";
import {
  Order, Packet, State,
} from "@atomone/atomone-types/ibc/core/channel/v1/channel.js";
import {
  MsgAcknowledgement,
  MsgChannelOpenAck,
  MsgChannelOpenConfirm,
  MsgChannelOpenInit,
  MsgChannelOpenTry,
  MsgRecvPacket,
  MsgTimeout,
} from "@atomone/atomone-types/ibc/core/channel/v1/tx.js";
import {
  Acknowledgement, Packet as PacketV2,
} from "@atomone/atomone-types/ibc/core/channel/v2/packet.js";
import {
  MsgAcknowledgement as MsgAcknowledgementV2, MsgRecvPacket as MsgRecvPacketV2, MsgSendPacket, MsgTimeout as MsgTimeoutV2,
} from "@atomone/atomone-types/ibc/core/channel/v2/tx.js";
import {
  Height,
} from "@atomone/atomone-types/ibc/core/client/v1/client.js";
import {
  MsgCreateClient,
  MsgUpdateClient,
} from "@atomone/atomone-types/ibc/core/client/v1/tx.js";
import {
  MsgRegisterCounterparty,
} from "@atomone/atomone-types/ibc/core/client/v2/tx.js";
import {
  Version,
} from "@atomone/atomone-types/ibc/core/connection/v1/connection.js";
import {
  QueryConnectionResponse,
} from "@atomone/atomone-types/ibc/core/connection/v1/query.js";
import {
  MsgConnectionOpenAck,
  MsgConnectionOpenConfirm,
  MsgConnectionOpenInit,
  MsgConnectionOpenTry,
} from "@atomone/atomone-types/ibc/core/connection/v1/tx.js";
import {
  ClientState as TendermintClientState,
  ConsensusState as TendermintConsensusState,
  Header as TendermintHeader,
} from "@atomone/atomone-types/ibc/lightclients/tendermint/v1/tendermint.js";
import {
  Commit, Header, SignedHeader,
} from "@atomone/atomone-types/tendermint/types/types.js";
import {
  blockIDFlagFromJSON, ValidatorSet,
} from "@atomone/atomone-types/tendermint/types/validator.js";
import {
  fromHex, toAscii, toHex,
} from "@cosmjs/encoding";
import {
  GeneratedType,
  OfflineSigner, Registry,
} from "@cosmjs/proto-signing";
import {
  AuthExtension,
  BankExtension,
  defaultRegistryTypes,
  fromTendermintEvent,
  GasPrice,
  isDeliverTxFailure,
  QueryClient,
  setupAuthExtension,
  setupBankExtension,
  setupStakingExtension,
  SigningStargateClient,
  SigningStargateClientOptions,
  StakingExtension,
} from "@cosmjs/stargate";
import {
  comet38,
  CometClient, connectComet, ReadonlyDateWithNanoseconds,
  tendermint37,
} from "@cosmjs/tendermint-rpc";
import {
  arrayContentEquals, assert, sleep,
} from "@cosmjs/utils";
import {
  ibc,
} from "@gnolang/gno-types";

import {
  Ack, AckV2, AckV2WithMetadata, AckWithMetadata, AnyClientState, AnyConsensusState, BlockResultsResponse, BlockSearchResponse, ChannelHandshakeProof, ChannelInfo, ClientStatus, ClientType, CometCommitResponse, CometHeader, ConnectionHandshakeProof, ConsensusStateSummary, CreateChannelResult, CreateClientResult, CreateConnectionResult, DataProof, FullProof, HeaderSummary, MsgResult, PacketV2WithMetadata, PacketWithMetadata, ProvenQuery, TxSearchResponse,
} from "../../types/index.js";
import {
  findUpdateClientHeader, parseClientStatus, summarizeConsensusState, timestampToNanos,
} from "../../utils/misbehaviour.js";
import {
  buildTendermintClientState, buildTendermintConsensusState, checkAndParseOp, convertProofsToIcs23, createDeliverTxFailureMessage, deepCloneAndMutate, heightQueryString, isTrustVerifyError, mapRpcPubKeyToProto, mergeUint8Arrays, parseAcksFromTxEvents, parseAcksFromTxEventsV2, parsePacketsFromBlockResult, parsePacketsFromBlockResultV2, parsePacketsFromTendermintEvents, parsePacketsFromTendermintEventsV2, parseRevisionNumber, presentPacketData, subtractBlock, timestampFromDateNanos, toBase64AsAny, toIntHeight, validateIbcIdentifier,
} from "../../utils/utils.js";
import {
  IbcExtension, setupIbcExtension,
} from "../../v1queries/ibc.js";
import {
  IbcV2Extension, setupIbcV2Extension,
} from "../../v2queries/ibc.js";
import {
  BaseIbcClient, BaseIbcClientOptions, isGno, isTendermint,
} from "../BaseIbcClient.js";
import {
  EthereumClientState, EthereumConsensusState, EthereumLightClientHeader,
} from "../ethereum/types.js";

const ibcRegistryInstance = new Registry([...defaultRegistryTypes, ["/ibc.core.client.v1.MsgCreateClient", MsgCreateClient as unknown as GeneratedType], ["/ibc.core.client.v1.MsgUpdateClient", MsgUpdateClient as unknown as GeneratedType], ["/ibc.core.client.v2.MsgRegisterCounterparty", MsgRegisterCounterparty as unknown as GeneratedType], ["/ibc.core.connection.v1.MsgConnectionOpenInit", MsgConnectionOpenInit as unknown as GeneratedType], ["/ibc.core.connection.v1.MsgConnectionOpenTry", MsgConnectionOpenTry as unknown as GeneratedType], ["/ibc.core.connection.v1.MsgConnectionOpenAck", MsgConnectionOpenAck as unknown as GeneratedType], ["/ibc.core.connection.v1.MsgConnectionOpenConfirm", MsgConnectionOpenConfirm as unknown as GeneratedType], ["/ibc.core.channel.v1.MsgChannelOpenInit", MsgChannelOpenInit as unknown as GeneratedType], ["/ibc.core.channel.v1.MsgChannelOpenTry", MsgChannelOpenTry as unknown as GeneratedType], ["/ibc.core.channel.v1.MsgChannelOpenAck", MsgChannelOpenAck as unknown as GeneratedType], ["/ibc.core.channel.v1.MsgChannelOpenConfirm", MsgChannelOpenConfirm as unknown as GeneratedType], ["/ibc.core.channel.v1.MsgRecvPacket", MsgRecvPacket as unknown as GeneratedType], ["/ibc.core.channel.v1.MsgAcknowledgement", MsgAcknowledgement as unknown as GeneratedType], ["/ibc.core.channel.v1.MsgTimeout", MsgTimeout as unknown as GeneratedType], ["/ibc.core.channel.v2.MsgSendPacket", MsgSendPacket as unknown as GeneratedType], ["/ibc.core.channel.v2.MsgRecvPacket", MsgRecvPacketV2 as unknown as GeneratedType], ["/ibc.core.channel.v2.MsgAcknowledgement", MsgAcknowledgementV2 as unknown as GeneratedType], ["/ibc.core.channel.v2.MsgTimeout", MsgTimeoutV2 as unknown as GeneratedType], ["/ibc.applications.transfer.v1.MsgTransfer", MsgTransfer as unknown as GeneratedType]]);
export type TendermintIbcClientOptions = SigningStargateClientOptions & BaseIbcClientOptions & {
  gasPrice: GasPrice
  gasAdjustment?: number
};

const defaultMerklePrefix = {
  keyPrefix: toAscii("ibc"),
};
const defaultConnectionVersion: Version = {
  identifier: "1",
  features: ["ORDER_ORDERED", "ORDER_UNORDERED"],
};
// this is a sane default, but we can revisit it
const defaultDelayPeriod = 0n;

export interface TendermintIbcClientTypes {
  header: CometHeader
  consensusState: TendermintConsensusState
  clientState: TendermintClientState
  lightClientHeader: TendermintHeader
}

/** How many of a node's latest blocks scanHorizon looks for in its event index. */
const INDEX_WINDOW = 1000;

export class TendermintIbcClient extends BaseIbcClient<TendermintIbcClientTypes> {
  public readonly gasPrice: GasPrice;
  public readonly gasAdjustment: number;
  public readonly sign: SigningStargateClient;
  public readonly tm: CometClient;

  public readonly query: QueryClient
    & AuthExtension
    & BankExtension
    & IbcExtension
    & IbcV2Extension
    & StakingExtension;

  public static async connectWithSigner(
    endpoint: string,
    signer: OfflineSigner,
    options: Partial<TendermintIbcClientOptions>,
  ): Promise<TendermintIbcClient> {
    const accounts = await signer.getAccounts();
    if (accounts.length === 0) {
      throw new Error("No accounts found in signer");
    }
    options.senderAddress = accounts[0].address;
    // override any registry setup, use the other options
    const mergedOptions = {
      ...options,
      registry: ibcRegistryInstance,
    };
    const tmClient = await connectComet(endpoint);
    const signingClient = SigningStargateClient.createWithSigner(
      tmClient, signer, mergedOptions,
    );
    const chainId = await signingClient.getChainId();
    options.chainId = chainId;
    options.clientType = ClientType.Tendermint;
    options.revisionNumber = parseRevisionNumber(chainId);
    return new TendermintIbcClient(
      signingClient, tmClient, options as TendermintIbcClientOptions,
    );
  }

  private constructor(
    signingClient: SigningStargateClient,
    tmClient: CometClient,
    options: TendermintIbcClientOptions,
  ) {
    super(options);
    this.sign = signingClient;
    this.tm = tmClient;
    this.gasPrice = options.gasPrice;
    this.gasAdjustment = options.gasAdjustment ?? 1.4;
    this.query = QueryClient.withExtensions(
      tmClient, setupAuthExtension, setupBankExtension, setupIbcExtension, setupStakingExtension, setupIbcV2Extension,
    );
  }

  private debugMsg<T extends Record<string, unknown>>(label: string, msg: T, mutate: (m: T) => void): void {
    if (this.logger.isLevelEnabled("debug")) {
      this.logger.debug(label, deepCloneAndMutate(msg, mutate));
    }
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
    return this.revisionHeight(header.height + blocksInFuture);
  }

  public getChainId(): Promise<string> {
    this.logger.verbose("Get chain ID");
    return this.sign.getChainId();
  }

  public async header(height: number): Promise<CometHeader> {
    this.logger.verbose(`Get header for height ${height}`);
    // TODO: expose header method on tmClient and use that
    const resp = await this.tm.blockchain(height, height);
    if (resp.blockMetas.length === 0) {
      throw new Error(`No block found at height ${height}`);
    }
    return resp.blockMetas[0].header;
  }

  public async latestHeader(): Promise<CometHeader> {
    // TODO: expose header method on tmClient and use that
    const block = await this.tm.block();
    return block.block.header;
  }

  public async currentTime(): Promise<ReadonlyDateWithNanoseconds> {
    // const status = await this.tm.status();
    // return status.syncInfo.latestBlockTime;
    return (await this.latestHeader()).time;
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
  /** The lowest block the node serves, below which it has pruned. */
  public async earliestAvailableHeight(): Promise<number | undefined> {
    return (await this.tm.status()).syncInfo.earliestBlockHeight;
  }

  /**
   * The highest height the node's event index is complete through. Packets
   * and acks are read with tx_search and block_search, from an index the
   * node's IndexerService fills after each commit, asynchronously: the
   * node's height says nothing of it. The service takes the blocks one at a
   * time, in order, and indexes a block's events before its transactions
   * (CometBFT state/txindex/indexer_service.go), so the latest block
   * block_search finds, H, means the transactions of every block through
   * H - 1 and the block events through H are indexed: H - 1. Throws when
   * none of the latest INDEX_WINDOW blocks is indexed, as the round must
   * then not move its floors.
   */
  public async scanHorizon(): Promise<number> {
    const height = await this.currentHeight();
    const from = Math.max(1, height - INDEX_WINDOW);
    const search = await this.tm.blockSearch({
      query: `block.height >= ${from}`,
      order_by: "desc",
      page: 1,
      per_page: 1,
    });
    const indexed = search.blocks[0]?.block.header.height;
    if (indexed === undefined) {
      throw new Error(`${this.chainId}'s event index has none of the blocks from ${from} to ${height}: its indexer lags or is off; retry later`);
    }
    return indexed - 1;
  }

  public async waitForIndexer(): Promise<void> {
    await sleep(this.estimatedIndexerTime);
  }

  public getTendermintCommit(height?: number): Promise<CometCommitResponse> {
    this.logger.verbose(
      height === undefined
        ? "Get latest commit"
        : `Get commit for height ${height}`,
    );
    return this.tm.commit(height);
  }

  /** Returns the unbonding period in seconds */
  public async getUnbondingPeriod(): Promise<number> {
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
    return seconds;
  }

  public async getSignedHeader(height?: number): Promise<SignedHeader> {
    const {
      header: rpcHeader, commit: rpcCommit,
    }
      = await this.getTendermintCommit(height);
    const header = Header.fromPartial({
      ...rpcHeader,
      version: {
        block: BigInt(rpcHeader.version.block),
        app: BigInt(rpcHeader.version.app),
      },
      height: BigInt(rpcHeader.height),
      time: timestampFromDateNanos(rpcHeader.time),
      lastBlockId: {
        hash: rpcHeader.lastBlockId?.hash,
        partSetHeader: rpcHeader.lastBlockId?.parts,
      },
    });

    const signatures = rpcCommit.signatures.map(sig => ({
      ...sig,
      timestamp: sig.timestamp && timestampFromDateNanos(sig.timestamp),
      blockIdFlag: blockIDFlagFromJSON(sig.blockIdFlag),
    }));
    const commit = Commit.fromPartial({
      height: BigInt(rpcCommit.height),
      round: rpcCommit.round,
      blockId: {
        hash: rpcCommit.blockId.hash,
        partSetHeader: rpcCommit.blockId.parts,
      },
      signatures,
    });
    // For the vote sign bytes, it checks (from the commit):
    //   Height, Round, BlockId, TimeStamp, ChainID

    return {
      header,
      commit,
    };
  }

  public async getValidatorSet(height: number): Promise<ValidatorSet> {
    this.logger.verbose(`Get validator set for height ${height}`);
    // we need to query the header to find out who the proposer was, and pull them out
    const {
      proposerAddress,
    } = await this.header(height);
    const validators = await this.tm.validatorsAll(height);
    const mappedValidators = validators.validators.map(val => ({
      address: val.address,
      pubKey: mapRpcPubKeyToProto(val.pubkey),
      votingPower: val.votingPower,
      proposerPriority: val.proposerPriority
        ? BigInt(val.proposerPriority)
        : undefined,
    }));
    const totalPower = validators.validators.reduce(
      (accumulator, v) => accumulator + v.votingPower, BigInt(0),
    );
    const proposer = mappedValidators.find(val =>
      arrayContentEquals(val.address, proposerAddress),
    );
    return ValidatorSet.fromPartial({
      validators: mappedValidators,
      totalVotingPower: totalPower,
      proposer,
    });
  }

  // this builds a header to update a remote client.
  // you must pass the last known height on the remote side so we can properly generate it.
  // If targetHeight is provided, the header is built at that height; otherwise
  // it updates to the latest state of this chain. A specific targetHeight is
  // used by bisection to insert an intermediate update when validator-set
  // churn between lastHeight and the latest header breaks the trust level.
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
  public async buildHeader(lastHeight: number, targetHeight?: number): Promise<TendermintHeader> {
    const signedHeader = await this.getSignedHeader(targetHeight);
    // "assert that trustedVals is NextValidators of last trusted header"
    // https://github.com/cosmos/cosmos-sdk/blob/v0.41.0/x/ibc/light-clients/07-tendermint/types/update.go#L74
    const validatorHeight = lastHeight + 1;
    if (!signedHeader.header) {
      throw new Error("Signed header is missing header field");
    }
    const curHeight = Number(signedHeader.header.height);
    return TendermintHeader.fromPartial({
      signedHeader,
      validatorSet: await this.getValidatorSet(curHeight),
      trustedHeight: this.revisionHeight(lastHeight),
      trustedValidators: await this.getValidatorSet(validatorHeight),
    });
  }

  public async getTendermintConsensusStateAtHeight(clientId: string, consensusHeight?: Height): Promise<TendermintConsensusState> {
    const consensusState = await this.query.ibc.client.consensusStateTm(clientId, consensusHeight);
    if (!consensusState) {
      throw new Error(`Consensus state not found for client ID ${clientId} at height ${consensusHeight}`);
    }
    return consensusState;
  }

  public async getGnoConsensusStateAtHeight(clientId: string, consensusHeight?: Height): Promise<ibc.lightclients.gno.v1.gno.ConsensusState> {
    const consensusState = await this.query.ibc.client.consensusState(clientId, consensusHeight);
    if (!consensusState || !consensusState.consensusState) {
      throw new Error(`Consensus state not found for client ID ${clientId} at height ${consensusHeight}`);
    }
    const gnoConsensusState = ibc.lightclients.gno.v1.gno.ConsensusState.decode(consensusState.consensusState.value);
    return gnoConsensusState;
  }

  public async getLatestTendermintClientState(clientId: string): Promise<TendermintClientState> {
    const clientState = await this.query.ibc.client.stateTm(clientId);
    if (!clientState) {
      throw new Error(`Client state not found for client ID ${clientId}`);
    }
    return clientState;
  }

  public async getLatestGnoClientState(clientId: string): Promise<ibc.lightclients.gno.v1.gno.ClientState> {
    const clientState = await this.query.ibc.client.state(clientId);
    if (!clientState || !clientState.clientState) {
      throw new Error(`Client state not found for client ID ${clientId}`);
    }
    const gnoClientState = ibc.lightclients.gno.v1.gno.ClientState.decode(clientState.clientState.value);
    return gnoClientState;
  }

  public async getConsensusStateAtHeight(clientId: string, type: ClientType, consensusHeight?: Height): Promise<AnyConsensusState> {
    if (type === ClientType.Tendermint) {
      return this.getTendermintConsensusStateAtHeight(clientId, consensusHeight);
    }
    if (type === ClientType.Gno) {
      return this.getGnoConsensusStateAtHeight(clientId, consensusHeight);
    }
    throw new Error(`Unsupported chain type ${type} for getting consensus state.`);
  }

  public async getLatestClientState(clientId: string, type: ClientType): Promise<AnyClientState> {
    if (type === ClientType.Tendermint) {
      return this.getLatestTendermintClientState(clientId);
    }
    if (type === ClientType.Gno) {
      return this.getLatestGnoClientState(clientId);
    }
    throw new Error(`Unsupported chain type ${type} for getting latest client state.`);
  }

  public async getClientStatus(clientId: string): Promise<ClientStatus> {
    const {
      status,
    } = await this.query.ibc.client.status(clientId);
    return parseClientStatus(status);
  }

  public async getConsensusStatesAfter(clientId: string, type: ClientType, afterRevisionHeight: bigint, limit: number): Promise<ConsensusStateSummary[]> {
    const heights = (await this.query.ibc.client.allConsensusStateHeights(clientId))
      .filter(height => height.revisionHeight > afterRevisionHeight)
      .sort((a, b) => (a.revisionNumber === b.revisionNumber
        ? Number(a.revisionHeight - b.revisionHeight)
        : Number(a.revisionNumber - b.revisionNumber)))
      .slice(0, limit);
    const summaries: ConsensusStateSummary[] = [];
    for (const height of heights) {
      summaries.push(summarizeConsensusState(height, await this.getConsensusStateAtHeight(clientId, type, height)));
    }
    return summaries;
  }

  public async getHeaderSummary(height: number): Promise<HeaderSummary> {
    const header = await this.header(height);
    return {
      height,
      timestampNanos: timestampToNanos(timestampFromDateNanos(header.time)),
      appHash: header.appHash,
      nextValidatorsHash: header.nextValidatorsHash,
    };
  }

  public async findConflictingHeader(clientId: string, height: Height): Promise<Any | undefined> {
    const client = validateIbcIdentifier(clientId, "clientId");
    const updates = `update_client.client_id='${client}'`;
    // ibc-go still emits the deprecated single-height attribute; fall back to
    // the client's most recent updates when a node does not index it.
    const searches = [
      () => this.searchTendermintTxs(`${updates} AND update_client.consensus_height='${height.revisionNumber}-${height.revisionHeight}'`),
      () => this.tm.txSearch({
        query: updates,
        order_by: "desc",
        per_page: 100,
      }),
    ];
    for (const search of searches) {
      const {
        txs,
      } = await search();
      for (const {
        tx,
      } of txs) {
        const header = findUpdateClientHeader(tx, clientId, height.revisionHeight);
        if (header) {
          return header;
        }
      }
    }
    return undefined;
  }

  public async submitMisbehaviour(clientId: string, misbehaviour: Any): Promise<MsgResult> {
    this.logger.info(`Submit misbehaviour for client ${clientId}`);
    const senderAddress = this.senderAddress;
    const updateMsg = {
      typeUrl: "/ibc.core.client.v1.MsgUpdateClient",
      value: MsgUpdateClient.fromPartial({
        signer: senderAddress,
        clientId,
        clientMessage: misbehaviour,
      }),
    };
    this.debugMsg("MsgUpdateClient (misbehaviour)", updateMsg, (mutableMsg) => {
      if (mutableMsg.value.clientMessage?.value) {
        mutableMsg.value.clientMessage.value = toBase64AsAny(mutableMsg.value.clientMessage.value);
      }
    });
    const result = await this.sign.signAndBroadcast(senderAddress, [updateMsg], this.gasAdjustment);
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public async submitConflictingHeader(clientId: string, src: BaseIbcClient, trustedHeight: number, targetHeight: number): Promise<number> {
    return this.updateClientBisect(clientId, src, trustedHeight, targetHeight);
  }

  // trustedHeight must be proven by the client on the destination chain
  // and include a proof for the connOpenInit (eg. must be 1 or more blocks after the
  // block connOpenInit Tx was in).
  //
  // pass a header height that was previously updated to on the remote chain using updateClient.
  // note: the queries will be for the block before this header, so the proofs match up (appHash is on H+1)
  public async getConnectionHandshakeProof(
    clientId: string,
    connectionId: string,
    headerHeight: Height | number,
  ): Promise<ConnectionHandshakeProof> {
    const proofHeight = this.ensureRevisionHeight(headerHeight);
    const queryHeight = subtractBlock(proofHeight, 1n);

    const {
      data: clientState,
      proof: proofClient,
      // proofHeight,
    } = await this.getRawClientStateProof(clientId, queryHeight);

    // This is the most recent state we have on this chain of the other
    const {
      latestHeight: consensusHeight,
    }
      = await this.query.ibc.client.stateTm(clientId);
    assert(consensusHeight);

    // get the init proof
    const {
      proof: proofConnection,
    }
      = await this.getRawConnectionProof(
        connectionId, queryHeight,
      );

    // get the consensus proof
    const {
      proof: proofConsensus,
    }
      = await this.getRawConsensusStateProof(
        clientId, consensusHeight, queryHeight,
      );

    return {
      clientId,
      clientState,
      connectionId,
      proofHeight,
      proofConnection,
      proofClient,
      proofConsensus,
      consensusHeight,
    };
  }

  public async getChannelHandshakeProof(
    portId: string,
    channelId: string,
    headerHeight: Height | number,
  ): Promise<ChannelHandshakeProof> {
    const proofHeight = this.ensureRevisionHeight(headerHeight);
    const queryHeight = subtractBlock(proofHeight, 1n);

    const {
      proof,
    } = await this.getRawChannelProof(
      portId, channelId, queryHeight,
    );

    return {
      id: {
        portId,
        channelId,
      },
      proofHeight,
      proof,
    };
  }

  public async getPacketProof(
    packet: Packet,
    headerHeight: Height | number,
  ): Promise<DataProof> {
    const proofHeight = this.ensureRevisionHeight(headerHeight);
    const queryHeight = subtractBlock(proofHeight, 1n);

    const proof = await this.getRawPacketCommitmentProof(
      packet.sourcePort, packet.sourceChannel, packet.sequence, queryHeight,
    );

    return proof;
  }

  public async getAckProof(
    originalPacket: Packet,
    headerHeight: Height | number,
  ): Promise<DataProof> {
    const proofHeight = this.ensureRevisionHeight(headerHeight);
    const queryHeight = subtractBlock(proofHeight, 1n);

    const proof = await this.getRawPacketAcknowledgementProof(
      originalPacket.destinationPort, originalPacket.destinationChannel, originalPacket.sequence, queryHeight,
    );
    return proof;
  }

  public async getTimeoutProof(
    originalPacket: Packet,
    headerHeight: Height | number,
  ): Promise<DataProof> {
    const proofHeight = this.ensureRevisionHeight(headerHeight);
    const queryHeight = subtractBlock(proofHeight, 1n);

    const proof = await this.getRawReceiptProof(
      originalPacket.destinationPort, originalPacket.destinationChannel, originalPacket.sequence, queryHeight,
    );
    return proof;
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
    let trustedHeight: number;
    if (isTendermint(src)) {
      const {
        latestHeight,
      } = await this.query.ibc.client.stateTm(clientId);
      trustedHeight = toIntHeight(latestHeight);
    }
    else if (isGno(src)) {
      const state = await this.query.ibc.client.state(clientId);
      const clientState = ibc.lightclients.gno.v1.gno.ClientState.decode(state?.clientState?.value ?? new Uint8Array());
      trustedHeight = toIntHeight(clientState.latestHeight);
    }
    else {
      throw new Error(`Unsupported client type for updateClient: ${src.clientType}`);
    }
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
    this.logger.verbose("Create Tendermint client");
    const senderAddress = this.senderAddress;
    const createMsg = {
      typeUrl: "/ibc.core.client.v1.MsgCreateClient",
      value: MsgCreateClient.fromPartial({
        signer: senderAddress,
        clientState: {
          typeUrl: "/ibc.lightclients.tendermint.v1.ClientState",
          value: TendermintClientState.encode(clientState).finish(),
        },
        consensusState: {
          typeUrl: "/ibc.lightclients.tendermint.v1.ConsensusState",
          value: TendermintConsensusState.encode(consensusState).finish(),
        },
      }),
    };
    this.logger.debug("MsgCreateClient", createMsg);

    const result = await this.sign.signAndBroadcast(
      senderAddress, [createMsg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }

    const clientId = result.events
      .find(x => x.type === "create_client")
      ?.attributes.find(x => x.key === "client_id")?.value;
    if (!clientId) {
      throw new Error("Could not read TX events.");
    }

    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
      clientId,
    };
  }

  public async createGnoClient(
    clientState: ibc.lightclients.gno.v1.gno.ClientState,
    consensusState: ibc.lightclients.gno.v1.gno.ConsensusState,
  ): Promise<CreateClientResult> {
    this.logger.verbose("Create Gno client");
    const senderAddress = this.senderAddress;
    const createMsg = {
      typeUrl: "/ibc.core.client.v1.MsgCreateClient",
      value: MsgCreateClient.fromPartial({
        signer: senderAddress,
        clientState: {
          typeUrl: "/ibc.lightclients.gno.v1.ClientState",
          value: ibc.lightclients.gno.v1.gno.ClientState.encode(clientState).finish(),
        },
        consensusState: {
          typeUrl: "/ibc.lightclients.gno.v1.ConsensusState",
          value: ibc.lightclients.gno.v1.gno.ConsensusState.encode(consensusState).finish(),
        },
      }),
    };
    this.logger.debug("MsgCreateClient", createMsg);

    const result = await this.sign.signAndBroadcast(
      senderAddress, [createMsg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }

    const clientId = result.events
      .find(x => x.type === "create_client")
      ?.attributes.find(x => x.key === "client_id")?.value;
    if (!clientId) {
      throw new Error("Could not read TX events.");
    }

    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
      clientId,
    };
  }

  public async updateTendermintClient(
    clientId: string,
    header: TendermintHeader,
  ): Promise<MsgResult> {
    this.logger.verbose(`Update Tendermint client ${clientId}`);
    const senderAddress = this.senderAddress;
    const updateMsg = {
      typeUrl: "/ibc.core.client.v1.MsgUpdateClient",
      value: MsgUpdateClient.fromPartial({
        signer: senderAddress,
        clientId,
        clientMessage: {
          typeUrl: "/ibc.lightclients.tendermint.v1.Header",
          value: TendermintHeader.encode(header).finish(),
        },
      }),
    };

    this.debugMsg("MsgUpdateClient", updateMsg, (mutableMsg) => {
      if (mutableMsg.value.clientMessage?.value) {
        mutableMsg.value.clientMessage.value = toBase64AsAny(
          mutableMsg.value.clientMessage.value,
        );
      }
    });

    const result = await this.sign.signAndBroadcast(
      senderAddress, [updateMsg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public async updateGnoClient(
    clientId: string,
    header: ibc.lightclients.gno.v1.gno.Header,
  ): Promise<MsgResult> {
    this.logger.verbose(`Update Gno client ${clientId}`);
    const senderAddress = this.senderAddress;
    const updateMsg = {
      typeUrl: "/ibc.core.client.v1.MsgUpdateClient",
      value: MsgUpdateClient.fromPartial({
        signer: senderAddress,
        clientId,
        clientMessage: {
          typeUrl: "/ibc.lightclients.gno.v1.Header",
          value: ibc.lightclients.gno.v1.gno.Header.encode(header).finish(),
        },
      }),
    };

    this.debugMsg("MsgUpdateClient", updateMsg, (mutableMsg) => {
      if (mutableMsg.value.clientMessage?.value) {
        mutableMsg.value.clientMessage.value = toBase64AsAny(
          mutableMsg.value.clientMessage.value,
        );
      }
    });

    const result = await this.sign.signAndBroadcast(
      senderAddress, [updateMsg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public async createEthereumClient(
    _clientState: EthereumClientState,
    _consensusState: EthereumConsensusState,
  ): Promise<CreateClientResult> {
    throw new Error("Ethereum light clients are not supported on Cosmos chains");
  }

  public async updateEthereumClient(
    _clientId: string,
    _updates: EthereumLightClientHeader,
  ): Promise<MsgResult> {
    throw new Error("Ethereum light clients are not supported on Cosmos chains");
  }

  public async connOpenInit(
    clientId: string,
    remoteClientId: string,
  ): Promise<CreateConnectionResult> {
    this.logger.info(`Connection open init: ${clientId} => ${remoteClientId}`);
    const senderAddress = this.senderAddress;
    const msg = {
      typeUrl: "/ibc.core.connection.v1.MsgConnectionOpenInit",
      value: MsgConnectionOpenInit.fromPartial({
        clientId,
        counterparty: {
          clientId: remoteClientId,
          connectionId: "",
          prefix: defaultMerklePrefix,
        },
        version: defaultConnectionVersion,
        delayPeriod: defaultDelayPeriod,
        signer: senderAddress,
      }),
    };
    this.logger.debug("MsgConnectionOpenInit", msg);

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }

    const connectionId = result.events
      .find(x => x.type === "connection_open_init")
      ?.attributes.find(x => x.key === "connection_id")?.value;
    if (!connectionId) {
      throw new Error("Could not read TX events.");
    }

    this.logger.debug(`Connection open init successful: ${connectionId}`);
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
      connectionId,
    };
  }

  public async connOpenTry(
    myClientId: string,
    proof: ConnectionHandshakeProof,
  ): Promise<CreateConnectionResult> {
    this.logger.info(
      `Connection open try: ${myClientId} => ${proof.clientId} (${proof.connectionId})`,
    );
    const senderAddress = this.senderAddress;
    const {
      clientId,
      connectionId,
      clientState,
      proofHeight,
      proofConnection: proofInit,
      proofClient,
      proofConsensus,
      consensusHeight,
    } = proof;
    const msg = {
      typeUrl: "/ibc.core.connection.v1.MsgConnectionOpenTry",
      value: MsgConnectionOpenTry.fromPartial({
        clientId: myClientId,
        counterparty: {
          clientId,
          connectionId,
          prefix: defaultMerklePrefix,
        },
        delayPeriod: defaultDelayPeriod,
        counterpartyVersions: [defaultConnectionVersion],
        signer: senderAddress,
        clientState,
        proofHeight,
        proofInit,
        proofClient,
        proofConsensus,
        consensusHeight,
      }),
    };
    this.debugMsg("MsgConnectionOpenTry", msg, (mutableMsg) => {
      mutableMsg.value.proofClient = toBase64AsAny(
        mutableMsg.value.proofClient,
      );
      mutableMsg.value.proofConsensus = toBase64AsAny(
        mutableMsg.value.proofConsensus,
      );
      mutableMsg.value.proofInit = toBase64AsAny(mutableMsg.value.proofInit);
    });

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }

    const myConnectionId = result.events
      .find(x => x.type === "connection_open_try")
      ?.attributes.find(x => x.key === "connection_id")?.value;
    if (!myConnectionId) {
      throw new Error("Could not read TX events.");
    }

    this.logger.debug(
      `Connection open try successful: ${myConnectionId} => ${connectionId}`,
    );
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
      connectionId: myConnectionId,
    };
  }

  public async connOpenAck(
    myConnectionId: string,
    proof: ConnectionHandshakeProof,
  ): Promise<MsgResult> {
    this.logger.info(
      `Connection open ack: ${myConnectionId} => ${proof.connectionId}`,
    );
    const senderAddress = this.senderAddress;
    const {
      connectionId,
      clientState,
      proofHeight,
      proofConnection: proofTry,
      proofClient,
      proofConsensus,
      consensusHeight,
    } = proof;
    const msg = {
      typeUrl: "/ibc.core.connection.v1.MsgConnectionOpenAck",
      value: MsgConnectionOpenAck.fromPartial({
        connectionId: myConnectionId,
        counterpartyConnectionId: connectionId,
        version: defaultConnectionVersion,
        signer: senderAddress,
        clientState,
        proofHeight,
        proofTry,
        proofClient,
        proofConsensus,
        consensusHeight,
      }),
    };
    this.debugMsg("MsgConnectionOpenAck", msg, (mutableMsg) => {
      mutableMsg.value.proofConsensus = toBase64AsAny(
        mutableMsg.value.proofConsensus,
      );
      mutableMsg.value.proofTry = toBase64AsAny(mutableMsg.value.proofTry);
      mutableMsg.value.proofClient = toBase64AsAny(
        mutableMsg.value.proofClient,
      );
    });

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public async connOpenConfirm(
    myConnectionId: string,
    proof: ConnectionHandshakeProof,
  ): Promise<MsgResult> {
    this.logger.info(`Connection open confirm: ${myConnectionId}`);
    const senderAddress = this.senderAddress;
    const {
      proofHeight, proofConnection: proofAck,
    } = proof;
    const msg = {
      typeUrl: "/ibc.core.connection.v1.MsgConnectionOpenConfirm",
      value: MsgConnectionOpenConfirm.fromPartial({
        connectionId: myConnectionId,
        signer: senderAddress,
        proofHeight,
        proofAck,
      }),
    };
    this.debugMsg("MsgConnectionOpenConfirm", msg, (mutableMsg) => {
      mutableMsg.value.proofAck = toBase64AsAny(mutableMsg.value.proofAck);
    });

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public async channelOpenInit(
    portId: string,
    remotePortId: string,
    ordering: Order,
    connectionId: string,
    version: string,
  ): Promise<CreateChannelResult> {
    this.logger.verbose(
      `Channel open init: ${portId} => ${remotePortId} (${connectionId})`,
    );
    const senderAddress = this.senderAddress;
    const msg = {
      typeUrl: "/ibc.core.channel.v1.MsgChannelOpenInit",
      value: MsgChannelOpenInit.fromPartial({
        portId,
        channel: {
          state: State.STATE_INIT,
          ordering,
          counterparty: {
            portId: remotePortId,
            channelId: "",
          },
          connectionHops: [connectionId],
          version,
        },
        signer: senderAddress,
      }),
    };
    this.logger.debug("MsgChannelOpenInit", msg);

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }

    const channelId = result.events
      .find(x => x.type === "channel_open_init")
      ?.attributes.find(x => x.key === "channel_id")?.value;
    if (!channelId) {
      throw new Error("Could not read TX events.");
    }

    this.logger.debug(`Channel open init successful: ${channelId}`);
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
      channelId,
    };
  }

  public async channelOpenTry(
    portId: string,
    remote: ChannelInfo,
    ordering: Order,
    connectionId: string,
    version: string,
    counterpartyVersion: string,
    proof: ChannelHandshakeProof,
  ): Promise<CreateChannelResult> {
    this.logger.verbose(
      `Channel open try: ${portId} => ${remote.portId} (${remote.channelId})`,
    );
    const senderAddress = this.senderAddress;
    const {
      proofHeight, proof: proofInit,
    } = proof;
    const msg = {
      typeUrl: "/ibc.core.channel.v1.MsgChannelOpenTry",
      value: MsgChannelOpenTry.fromPartial({
        portId,
        counterpartyVersion,
        channel: {
          state: State.STATE_TRYOPEN,
          ordering,
          counterparty: remote,
          connectionHops: [connectionId],
          version,
        },
        proofInit,
        proofHeight,
        signer: senderAddress,
      }),
    };
    this.debugMsg("MsgChannelOpenTry", msg, (mutableMsg) => {
      mutableMsg.value.proofInit = toBase64AsAny(mutableMsg.value.proofInit);
    });

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }

    const channelId = result.events
      .find(x => x.type === "channel_open_try")
      ?.attributes.find(x => x.key === "channel_id")?.value;
    if (!channelId) {
      throw new Error("Could not read TX events.");
    }

    this.logger.debug(
      `Channel open try successful: ${channelId} => ${remote.channelId}`,
    );
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
      channelId,
    };
  }

  public async channelOpenAck(
    portId: string,
    channelId: string,
    counterpartyChannelId: string,
    counterpartyVersion: string,
    proof: ChannelHandshakeProof,
  ): Promise<MsgResult> {
    this.logger.verbose(
      `Channel open ack for port ${portId}: ${channelId} => ${counterpartyChannelId}`,
    );
    const senderAddress = this.senderAddress;
    const {
      proofHeight, proof: proofTry,
    } = proof;
    const msg = {
      typeUrl: "/ibc.core.channel.v1.MsgChannelOpenAck",
      value: MsgChannelOpenAck.fromPartial({
        portId,
        channelId,
        counterpartyChannelId,
        counterpartyVersion,
        proofTry,
        proofHeight,
        signer: senderAddress,
      }),
    };
    this.debugMsg("MsgChannelOpenAck", msg, (mutableMsg) => {
      mutableMsg.value.proofTry = toBase64AsAny(mutableMsg.value.proofTry);
    });

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public async channelOpenConfirm(
    portId: string,
    channelId: string,
    proof: ChannelHandshakeProof,
  ): Promise<MsgResult> {
    this.logger.verbose(
      `Channel open confirm for port ${portId}: ${channelId} => ${proof.id.channelId}`,
    );
    const senderAddress = this.senderAddress;
    const {
      proofHeight, proof: proofAck,
    } = proof;
    const msg = {
      typeUrl: "/ibc.core.channel.v1.MsgChannelOpenConfirm",
      value: MsgChannelOpenConfirm.fromPartial({
        portId,
        channelId,
        proofAck,
        proofHeight,
        signer: senderAddress,
      }),
    };
    this.debugMsg("MsgChannelOpenConfirm", msg, (mutableMsg) => {
      mutableMsg.value.proofAck = toBase64AsAny(mutableMsg.value.proofAck);
    });

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public receivePacket(
    packet: Packet,
    proofCommitment: Uint8Array,
    proofHeight?: Height,
  ): Promise<MsgResult> {
    return this.receivePackets([packet], [proofCommitment], proofHeight);
  }

  public async receivePackets(
    packets: readonly Packet[],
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

    const senderAddress = this.senderAddress;
    const msgs = [];
    for (let i = 0; i < packets.length; i++) {
      const packet = packets[i];
      this.logger.verbose(
        `Sending packet #${packet.sequence} from ${this.chainId}:${packet.sourceChannel}`, presentPacketData(packet.data),
      );

      const msg = {
        typeUrl: "/ibc.core.channel.v1.MsgRecvPacket",
        value: MsgRecvPacket.fromPartial({
          packet,
          proofCommitment: proofCommitments[i],
          proofHeight,
          signer: senderAddress,
        }),
      };
      msgs.push(msg);
    }
    if (this.logger.isLevelEnabled("debug")) {
      this.logger.debug("MsgRecvPacket(s)", {
        msgs: msgs.map(msg =>
          deepCloneAndMutate(msg, (mutableMsg) => {
            mutableMsg.value.proofCommitment = toBase64AsAny(
              mutableMsg.value.proofCommitment,
            );
            if (mutableMsg.value.packet?.data) {
              mutableMsg.value.packet.data = toBase64AsAny(
                mutableMsg.value.packet.data,
              );
            }
          }),
        ),
      });
    }
    const result = await this.sign.signAndBroadcast(
      senderAddress, msgs, this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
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

    const senderAddress = this.senderAddress;
    const msgs = [];
    for (let i = 0; i < packets.length; i++) {
      const packet = packets[i];
      this.logger.verbose(
        `Sending packet #${packet.sequence} from ${this.chainId}:${packet.sourceClient}`,
        (packet.payloads),
      );

      const msg = {
        typeUrl: "/ibc.core.channel.v2.MsgRecvPacket",
        value: MsgRecvPacketV2.fromPartial({
          packet,
          proofCommitment: proofCommitments[i],
          proofHeight,
          signer: senderAddress,
        }),
      };
      msgs.push(msg);
    }
    if (this.logger.isLevelEnabled("debug")) {
      this.logger.debug("MsgRecvPacket(s)", {
        msgs: msgs.map(msg =>
          deepCloneAndMutate(msg, (mutableMsg) => {
            mutableMsg.value.proofCommitment = toBase64AsAny(
              mutableMsg.value.proofCommitment,
            );
          }),
        ),
      });
    }
    const result = await this.sign.signAndBroadcast(
      senderAddress, msgs, this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public acknowledgePacket(
    ack: Ack,
    proofAcked: Uint8Array,
    proofHeight?: Height,
  ): Promise<MsgResult> {
    return this.acknowledgePackets([ack], [proofAcked], proofHeight);
  }

  public async acknowledgePackets(
    acks: readonly Ack[],
    proofAckeds: readonly Uint8Array[],
    proofHeight?: Height,
  ): Promise<MsgResult> {
    this.logger.verbose(`Acknowledge ${acks.length} packets...`);
    if (acks.length !== proofAckeds.length) {
      throw new Error(
        `Have ${acks.length} acks, but ${proofAckeds.length} proofs`,
      );
    }
    if (acks.length === 0) {
      throw new Error("Must submit at least 1 ack");
    }

    const senderAddress = this.senderAddress;
    const msgs = [];
    for (let i = 0; i < acks.length; i++) {
      const packet = acks[i].originalPacket;
      const acknowledgement = acks[i].acknowledgement;

      this.logger.verbose(
        `Ack packet #${packet.sequence} from ${this.chainId}:${packet.sourceChannel}`, {
          packet: presentPacketData(packet.data),
          ack: presentPacketData(acknowledgement),
        },
      );
      const msg = {
        typeUrl: "/ibc.core.channel.v1.MsgAcknowledgement",
        value: MsgAcknowledgement.fromPartial({
          packet,
          acknowledgement,
          proofAcked: proofAckeds[i],
          proofHeight,
          signer: senderAddress,
        }),
      };
      msgs.push(msg);
    }
    if (this.logger.isLevelEnabled("debug")) {
      this.logger.debug("MsgAcknowledgement(s)", {
        msgs: msgs.map(msg =>
          deepCloneAndMutate(msg, (mutableMsg) => {
            mutableMsg.value.acknowledgement = toBase64AsAny(
              mutableMsg.value.acknowledgement,
            );
            mutableMsg.value.proofAcked = toBase64AsAny(
              mutableMsg.value.proofAcked,
            );
            if (mutableMsg.value.packet?.data) {
              mutableMsg.value.packet.data = toBase64AsAny(
                mutableMsg.value.packet.data,
              );
            }
          }),
        ),
      });
    }
    const result = await this.sign.signAndBroadcast(
      senderAddress, msgs, this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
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
    this.logger.verbose(`Acknowledge ${acks.length} packets...`);
    if (acks.length !== proofAckeds.length) {
      throw new Error(
        `Have ${acks.length} acks, but ${proofAckeds.length} proofs`,
      );
    }
    if (acks.length === 0) {
      throw new Error("Must submit at least 1 ack");
    }

    const senderAddress = this.senderAddress;
    const msgs = [];
    for (let i = 0; i < acks.length; i++) {
      const packet = acks[i].originalPacket;
      const acknowledgement = Acknowledgement.decode(acks[i].acknowledgement);
      // TODO: construct Ack Message correctly
      this.logger.verbose(
        `Ack packet #${packet.sequence} from ${this.chainId}:${packet.sourceClient}`, {
          packet: packet.payloads,
          ack: acknowledgement,
        },
      );
      const msg = {
        typeUrl: "/ibc.core.channel.v2.MsgAcknowledgement",
        value: MsgAcknowledgementV2.fromPartial({
          packet,
          acknowledgement,
          proofAcked: proofAckeds[i],
          proofHeight,
          signer: senderAddress,
        }),
      };
      msgs.push(msg);
    }
    if (this.logger.isLevelEnabled("debug")) {
      this.logger.debug("MsgAcknowledgement(s)", {
        msgs: msgs.map(msg => ({
          typeUrl: msg.typeUrl,
          value: "(binary)",
        })),
      });
    }
    const result = await this.sign.signAndBroadcast(
      senderAddress, msgs, this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public timeoutPacket(
    packet: Packet,
    proofUnreceived: Uint8Array,
    nextSequenceRecv: bigint,
    proofHeight: Height,
  ): Promise<MsgResult> {
    return this.timeoutPackets(
      [packet], [proofUnreceived], [nextSequenceRecv], proofHeight,
    );
  }

  public async timeoutPackets(
    packets: Packet[],
    proofsUnreceived: Uint8Array[],
    nextSequenceRecv: bigint[],
    proofHeight: Height,
  ): Promise<MsgResult> {
    if (packets.length !== proofsUnreceived.length) {
      throw new Error("Packets and proofs must be same length");
    }
    if (packets.length !== nextSequenceRecv.length) {
      throw new Error("Packets and sequences must be same length");
    }

    this.logger.verbose(`Timeout ${packets.length} packets...`);
    const senderAddress = this.senderAddress;

    const msgs = [];
    for (let i = 0; i < packets.length; i++) {
      const packet = packets[i];
      this.logger.verbose(
        `Timeout packet #${packet.sequence} from ${this.chainId}:${packet.sourceChannel}`, presentPacketData(packet.data),
      );

      const channel = await this.getChannelV1Type(packet.destinationPort, packet.destinationChannel);

      const msg = {
        typeUrl: "/ibc.core.channel.v1.MsgTimeout",
        value: MsgTimeout.fromPartial({
          packet,
          proofUnreceived: proofsUnreceived[i],
          nextSequenceRecv: channel === Order.ORDER_ORDERED ? nextSequenceRecv[i] : packet.sequence,
          proofHeight,
          signer: senderAddress,
        }),
      };
      msgs.push(msg);
    }

    if (this.logger.isLevelEnabled("debug")) {
      this.logger.debug("MsgTimeout", {
        msgs: msgs.map(msg =>
          deepCloneAndMutate(msg, (mutableMsg) => {
            if (mutableMsg.value.packet?.data) {
              mutableMsg.value.packet.data = toBase64AsAny(
                mutableMsg.value.packet.data,
              );
            }
            mutableMsg.value.proofUnreceived = toBase64AsAny(
              mutableMsg.value.proofUnreceived,
            );
          }),
        ),
      });
    }
    const result = await this.sign.signAndBroadcast(
      senderAddress, msgs, this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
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

  public async getChannelV1Type(portId: string, channelId: string): Promise<Order> {
    const channel = await this.query.ibc.channel.channel(portId, channelId);
    if (!channel || !channel.channel) {
      throw new Error(`Channel not found for port ${portId} and channel ${channelId}`);
    }
    return channel.channel.ordering;
  }

  public async timeoutPacketsV2(
    packets: PacketV2[],
    proofsUnreceived: Uint8Array[],
    proofHeight: Height,
  ): Promise<MsgResult> {
    if (packets.length !== proofsUnreceived.length) {
      throw new Error("Packets and proofs must be same length");
    }

    this.logger.verbose(`Timeout ${packets.length} packets...`);
    const senderAddress = this.senderAddress;

    const msgs = [];
    for (let i = 0; i < packets.length; i++) {
      const packet = packets[i];
      this.logger.verbose(
        `Timeout packet #${packet.sequence} from ${this.chainId}:${packet.sourceClient}`, packet.payloads,
      );

      const msg = {
        typeUrl: "/ibc.core.channel.v2.MsgTimeout",
        value: MsgTimeoutV2.fromPartial({
          packet,
          proofUnreceived: proofsUnreceived[i],
          proofHeight,
          signer: senderAddress,
        }),
      };
      msgs.push(msg);
    }

    this.logger.debug("MsgTimeout", {
      msgs: msgs,
    });
    const result = await this.sign.signAndBroadcast(
      senderAddress, msgs, this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }
    return {
      events: result.events,
      transactionHash: result.transactionHash,
      height: result.height,
    };
  }

  public async queryRawProof(store: string, queryKey: Uint8Array, proofHeight: number): Promise<ProvenQuery> {
    const {
      key, value, height, proof, code, log,
    } = await this.tm.abciQuery({
      path: `/store/${store}/key`,
      data: queryKey,
      height: proofHeight,
      prove: true,
    });

    if (code) {
      throw new Error(`Query failed with (${code}): ${log}`);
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

    // we don't need the results, but we can ensure the data is the proper format
    checkAndParseOp(proof.ops[0], "ics23:iavl", key);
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

  public async registerCounterParty(clientId: string, counterpartyClientId: string, merklePrefix: Uint8Array, merklePathPrefix: Uint8Array = new Uint8Array()): Promise<MsgResult> {
    this.logger.verbose(
      `Register Counterparty : ${counterpartyClientId} => ${clientId}`,
    );
    const senderAddress = this.senderAddress;
    const msg = {
      typeUrl: "/ibc.core.client.v2.MsgRegisterCounterparty",
      value: MsgRegisterCounterparty.fromPartial({
        clientId: clientId.trim(),
        counterpartyClientId: counterpartyClientId.trim(),
        counterpartyMerklePrefix: [merklePrefix, merklePathPrefix],
        signer: senderAddress,
      }),
    };
    this.logger.debug("MsgRegisterCounterparty", msg);

    const result = await this.sign.signAndBroadcast(
      senderAddress, [msg], this.gasAdjustment,
    );
    if (isDeliverTxFailure(result)) {
      throw new Error(createDeliverTxFailureMessage(result));
    }

    return result;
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
  public async getRawChannelProof(portId: string, channelId: string, proofHeight: Height): Promise<DataProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = toAscii(
      `channelEnds/ports/${portId}/channels/${channelId}`,
    );
    const proven = await this.queryRawProof(
      "ibc", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);
    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawReceiptProof(portId: string, channelId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = toAscii(
      `receipts/ports/${portId}/channels/${channelId}/sequences/${sequence}`,
    );
    const proven = await this.queryRawProof(
      "ibc", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);
    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawReceiptProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const buf = Buffer.allocUnsafe(8);
    buf.writeBigUint64BE(sequence);
    const seq = Uint8Array.from(buf);
    const sep = fromHex("02");
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = mergeUint8Arrays(toAscii(
      `${clientId}`), sep, seq,
    );
    const proven = await this.queryRawProof(
      "ibc", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);
    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawPacketCommitmentProof(portId: string, channelId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = toAscii(
      `commitments/ports/${portId}/channels/${channelId}/sequences/${sequence}`,
    );
    const proven = await this.queryRawProof(
      "ibc", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);
    this.logger.debug(proven);
    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawPacketCommitmentProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    const buf = Buffer.allocUnsafe(8);
    buf.writeBigUint64BE(sequence);
    const seq = Uint8Array.from(buf);
    const sep = fromHex("01");
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = mergeUint8Arrays(toAscii(
      `${clientId}`), sep, seq,
    );
    const proven = await this.queryRawProof(
      "ibc", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);
    this.logger.debug(proven);
    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawPacketAcknowledgementProof(portId: string, channelId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = toAscii(
      `acks/ports/${portId}/channels/${channelId}/sequences/${sequence}`,
    );
    const proven = await this.queryRawProof(
      "ibc", key, Number(proofHeight.revisionHeight),
    );
    const proof = convertProofsToIcs23(proven.proof);

    return {
      data: proven.value,
      proof,
      proofHeight,
    };
  }

  public async getRawPacketAcknowledgementProofV2(clientId: string, sequence: bigint, proofHeight: Height): Promise<DataProof> {
    /* This replaces the QueryClient method which no longer supports QueryRawProof */

    const buf = Buffer.allocUnsafe(8);
    buf.writeBigUint64BE(sequence);
    const seq = Uint8Array.from(buf);
    const sep = fromHex("03");
    /* This replaces the QueryClient method which no longer supports QueryRawProof */
    const key = mergeUint8Arrays(toAscii(
      `${clientId}`), sep, seq,
    );
    const proven = await this.queryRawProof(
      "ibc", key, Number(proofHeight.revisionHeight),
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

  public async getNextSequenceRecv(portId: string, channelId: string): Promise<bigint> {
    const sequence = await this.query.ibc.channel.nextSequenceReceive(portId, channelId);
    this.logger.debug(`Next sequence receive for port ${portId} and channel ${channelId}`, sequence);
    if (!sequence) {
      throw new Error(`No next sequence receive found for port ${portId} and channel ${channelId}`);
    }
    return sequence.nextSequenceReceive;
  }

  public async getConnection(connectionId: string): Promise<Partial<QueryConnectionResponse>> {
    const connection = await this.query.ibc.connection.connection(connectionId);
    this.logger.debug(`Connection ${connectionId} found`, connection);
    if (!connection.connection) {
      throw new Error(`No connection ${connectionId} found`);
    }
    return connection;
  }

  public async getCounterparty(clientId: string): Promise<string> {
    const counterparty = await this.query.ibc.clientV2.counterparty(clientId);
    this.logger.debug(`Client ${clientId} found`, counterparty);
    if (!counterparty.counterpartyInfo) {
      throw new Error(`No counterparty for ${clientId} found`);
    }
    return counterparty.counterpartyInfo.clientId;
  }

  public async searchTendermintBlocks(query: string): Promise<BlockSearchResponse> {
    const search = await this.tm.blockSearchAll({
      query,
    });
    return search;
  }

  public async getTendermintBlockResults(height: number): Promise<BlockResultsResponse> {
    const result = await this.tm.blockResults(height) as tendermint37.BlockResultsResponse | comet38.BlockResultsResponse; // comet1 has completely different response type
    return result;
  }

  public async searchTendermintTxs(query: string): Promise<TxSearchResponse> {
    const search = await this.tm.txSearchAll({
      query,
    });
    return search;
  }

  public async querySentPackets(connectionId: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<PacketWithMetadata[]> {
    const txsPackets = await this.getPacketsFromTxs(connectionId, minHeight, maxHeight);
    const eventsPackets = await this.getPacketsFromBlockEvents(connectionId, minHeight, maxHeight);
    return ([] as PacketWithMetadata[])
      .concat(...txsPackets)
      .concat(...eventsPackets);
  }

  public async querySentPacketsV2(clientId: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<PacketV2WithMetadata[]> {
    const txsPackets = await this.getPacketsFromTxsV2(clientId, minHeight, maxHeight);
    const eventsPackets = await this.getPacketsFromBlockEventsV2(clientId, minHeight, maxHeight);
    // The event query selects the txs and blocks that sent a packet from
    // clientId, and parsing returns every packet they sent: a block whose
    // end-block logic sends over several clients (one per counterparty
    // chain) carries packets for the other paths too. Keep this path's.
    return ([] as PacketV2WithMetadata[])
      .concat(...txsPackets)
      .concat(...eventsPackets)
      .filter(({
        packet,
      }) => packet.sourceClient === clientId);
  }

  public async queryWrittenAcks(connectionId: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<AckWithMetadata[]> {
    let query = `write_acknowledgement.packet_connection='${validateIbcIdentifier(connectionId, "connectionId")}'`;
    if (minHeight) {
      query = `${query} AND tx.height>=${minHeight}`;
    }
    if (maxHeight) {
      query = `${query} AND tx.height<=${maxHeight}`;
    }

    const search = await this.searchTendermintTxs(query);
    const out = search.txs.flatMap(({
      height, result, hash,
    }) => {
      const events = result.events.map(fromTendermintEvent);
      // const sender = logs.findAttribute(parsedLogs, 'message', 'sender').value;
      return parseAcksFromTxEvents(events).map(
        (ack): AckWithMetadata => ({
          height,
          txHash: toHex(hash).toUpperCase(),
          txEvents: events,
          ...ack,
        }),
      );
    });
    return out;
  }

  public async queryWrittenAcksV2(clientId: string, minHeight: number | undefined, maxHeight: number | undefined): Promise<AckV2WithMetadata[]> {
    // TODO: Get V2 acks from events
    let query = `write_acknowledgement.packet_dest_client='${validateIbcIdentifier(clientId, "clientId")}'`;
    if (minHeight) {
      query = `${query} AND tx.height>=${minHeight}`;
    }
    if (maxHeight) {
      query = `${query} AND tx.height<=${maxHeight}`;
    }

    const search = await this.searchTendermintTxs(query);
    const out = search.txs.flatMap(({
      height, result, hash,
    }) => {
      const events = result.events.map(fromTendermintEvent);
      // const sender = logs.findAttribute(parsedLogs, 'message', 'sender').value;
      return parseAcksFromTxEventsV2(events).map(
        (ack): AckV2WithMetadata => ({
          height,
          txHash: toHex(hash).toUpperCase(),
          txEvents: events,
          ...ack,
        }),
      );
    });
    // As for sent packets: a tx that wrote acknowledgements over several
    // clients matches the query once, and parsing returns all of them.
    return out.filter(({
      originalPacket,
    }) => originalPacket.destinationClient === clientId);
  }

  public async queryUnreceivedPackets(portId: string, channelId: string, sequences: readonly number[]) {
    const res = await this.query.ibc.channel.unreceivedPackets(
      portId, channelId, sequences,
    );
    return res.sequences.map(seq => Number(seq));
  }

  public async queryUnreceivedPacketsV2(clientId: string, sequences: readonly bigint[]): Promise<bigint[]> {
    const res = await this.query.ibc.channelV2.unreceivedPackets(
      clientId, sequences,
    );
    return res.sequences;
  }

  public async queryCommitments(portId: string, channelId: string, sequence: bigint): Promise<Uint8Array> {
    const res = await this.query.ibc.channel.packetCommitment(
      portId, channelId, Number(sequence),
    );
    return res.commitment;
  }

  public async queryCommitmentsV2(clientId: string, sequence: bigint): Promise<Uint8Array> {
    const res = await this.query.ibc.channelV2.packetCommitment(
      clientId, sequence,
    );
    return res.commitment;
  }

  public async queryUnreceivedAcks(portId: string, channelId: string, sequences: readonly number[]) {
    const res = await this.query.ibc.channel.unreceivedAcks(
      portId, channelId, sequences,
    );
    return res.sequences.map(seq => Number(seq));
  }

  public async queryUnreceivedAcksV2(clientId: string, sequences: readonly bigint[]): Promise<bigint[]> {
    const res = await this.query.ibc.channelV2.unreceivedAcks(
      clientId, sequences,
    );
    return res.sequences;
  }

  public async buildCreateClientArgs(trustPeriodSec?: number | null): Promise<{
    consensusState: TendermintConsensusState
    clientState: TendermintClientState
  }> {
    const header = await this.latestHeader();
    const consensusState = buildTendermintConsensusState(header);
    const unbondingPeriodSec = await this.getUnbondingPeriod();
    if (trustPeriodSec === undefined || trustPeriodSec === null) {
      trustPeriodSec = Math.floor((unbondingPeriodSec * 2) / 3);
    }
    const clientState = buildTendermintClientState(
      this.chainId, unbondingPeriodSec, trustPeriodSec, this.revisionHeight(header.height),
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
    if (this.sign && "disconnect" in this.sign && typeof this.sign.disconnect === "function") {
      this.sign.disconnect();
    }
  }
}
