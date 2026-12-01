import {
  EventEmitter,
} from "node:events";

import {
  OfflineSigner,
} from "@cosmjs/proto-signing";
import {
  GasPrice,
} from "@cosmjs/stargate";
import {
  GnoWallet,
} from "@gnolang/gno-js-client";
import {
  Entry,
} from "@napi-rs/keyring";
import {
  Account,
} from "viem";
import * as winston from "winston";

import {
  ArcIbcClient,
} from "./clients/arc/IbcClient.js";
import {
  ArcChainConfig,
} from "./clients/arc/types.js";
import {
  BaseIbcClient,
} from "./clients/BaseIbcClient.js";
import {
  EthereumIbcClient,
} from "./clients/ethereum/IbcClient.js";
import {
  EthereumChainConfig,
} from "./clients/ethereum/types.js";
import {
  GnoIbcClient,
} from "./clients/gno/IbcClient.js";
import {
  TendermintIbcClient,
} from "./clients/tendermint/IbcClient.js";
import config from "./config/index.js";
import {
  Link,
} from "./links/v1/link.js";
import {
  Link as LinkV2,
} from "./links/v2/link.js";
import {
  processMisbehaviourEvidence,
} from "./misbehaviour/evidence.js";
import {
  closeDB,
} from "./storage/sqlite.js";
import {
  ChainFeesExtensions, ChainType, ClientStatus, isEvmChainType, MisbehaviourStatus, RelayedHeights, RelayPaths,
} from "./types/index.js";
import {
  getSigner,
} from "./utils/signers.js";
import {
  storage,
} from "./utils/storage.js";
import {
  getErrorMessage,
  getPrefix,
} from "./utils/utils.js";

async function getSenderAddress(signer: OfflineSigner, chainId: string): Promise<string> {
  const accounts = await signer.getAccounts();
  if (accounts.length === 0) {
    throw new Error(`No accounts found for chain ${chainId}`);
  }
  return accounts[0].address;
}

export class Relayer extends EventEmitter {
  private logger: winston.Logger;
  private relayedHeights: Map<number, RelayedHeights> = new Map();
  private relayPaths: RelayPaths[] = [];
  private links = new Map<number, Link | LinkV2>();
  private running: boolean = false;
  private loopPromise: Promise<void> | null = null;

  constructor(logger: winston.Logger) {
    super();
    this.logger = logger;
    this.on("error", (err) => {
      this.logger.error("Relayer error:", err);
    });
  }

  async getRelayPaths() {
    return storage.getRelayPaths();
  }

  async addNewRelayPath(
    chainIdA: string,
    nodeA: string,
    queryNodeA: string | undefined,
    chainIdB: string,
    nodeB: string,
    queryNodeB: string | undefined,
    chainTypeA: ChainType,
    chainTypeB: ChainType,
    version: number = 1,
  ) {
    const prefixA = await getPrefix(chainTypeA, nodeA);
    const prefixB = await getPrefix(chainTypeB, nodeB);
    const signerA = await getSigner(chainIdA, chainTypeA, {
      prefix: prefixA,
    });
    const signerB = await getSigner(chainIdB, chainTypeB, {
      prefix: prefixB,
    });
    // Ethereum and Arc price their own gas (EIP-1559).
    const feesA = isEvmChainType(chainTypeA) ? undefined : await storage.getChainFees(chainIdA);
    const feesB = isEvmChainType(chainTypeB) ? undefined : await storage.getChainFees(chainIdB);

    const clientA = isEvmChainType(chainTypeA)
      ? await this.connectEvmClient(chainIdA, chainTypeA, nodeA)
      : chainTypeA === ChainType.Cosmos
        ? await TendermintIbcClient.connectWithSigner(nodeA, signerA as OfflineSigner, {
          senderAddress: await getSenderAddress(signerA as OfflineSigner, chainIdA),
          logger: this.logger,
          gasPrice: GasPrice.fromString(feesA.gasPrice + feesA.gasDenom),
          gasAdjustment: feesA.gasAdjustment,
          estimatedBlockTime: 6000,
        })
        : await GnoIbcClient.connectWithSigner(nodeA, queryNodeA, signerA as GnoWallet, {
          senderAddress: (await (signerA as GnoWallet).getAddress()),
          logger: this.logger,
          gasPrice: GasPrice.fromString(feesA.gasPrice + feesA.gasDenom),
          gasAdjustment: feesA.gasAdjustment,
          addressPrefix: prefixA,
          estimatedBlockTime: 6000,
          maxDeposit: feesA.extensions?.maxDeposit,
        });
    const clientB = isEvmChainType(chainTypeB)
      ? await this.connectEvmClient(chainIdB, chainTypeB, nodeB)
      : chainTypeB === ChainType.Cosmos
        ? await TendermintIbcClient.connectWithSigner(nodeB, signerB as OfflineSigner, {
          senderAddress: await getSenderAddress(signerB as OfflineSigner, chainIdB),
          logger: this.logger,
          gasPrice: GasPrice.fromString(feesB.gasPrice + feesB.gasDenom),
          gasAdjustment: feesB.gasAdjustment,
          estimatedBlockTime: 6000,
        })
        : await GnoIbcClient.connectWithSigner(nodeB, queryNodeB, signerB as GnoWallet, {
          senderAddress: (await (signerB as GnoWallet).getAddress()),
          logger: this.logger,
          gasPrice: GasPrice.fromString(feesB.gasPrice + feesB.gasDenom),
          gasAdjustment: feesB.gasAdjustment,
          addressPrefix: prefixB,
          estimatedBlockTime: 6000,
          maxDeposit: feesB.extensions?.maxDeposit,
        });
    // Capture each chain's current height *before* the client/channel is
    // created. No IBC events for this path can exist below this height, so we
    // use it as the initial relay floor to avoid a "since genesis" event scan
    // on the first relay loop. Captured here (pre-creation) so it is provably
    // never above the client/channel creation height for either v1 or v2.
    const [initHeightA, initHeightB] = await Promise.all([clientA.currentHeight(), clientB.currentHeight()]);
    if (version === 1) {
      const link = await Link.createWithNewConnections(
        clientA, clientB, this.logger);

      const path = await storage.addRelayPath(
        chainIdA, nodeA, queryNodeA, chainIdB, nodeB, queryNodeB, chainTypeA, chainTypeB, link.endA.connectionID ?? link.endA.clientID, link.endB.connectionID ?? link.endB.clientID, version,
      );
      this.relayPaths = await storage.getRelayPaths();

      if (path) {
        // Seed heights before the link is visible to the relay loop so the
        // first query for this path is bounded, not a genesis scan.
        await this.seedInitialHeights(path.id, initHeightA, initHeightB);
        this.links.set(path.id, link);
        this.logger.info(`Added new relay path: ${path.chainIdA} (${path.chainTypeA}) <-> ${path.chainIdB} (${path.chainTypeB})`);
      }
      await link.createChannel(
        "A", "transfer", "transfer", 1, "ics20-1",
      );
    }
    else {
      const link = await LinkV2.createWithNewClientsV2(
        clientA, clientB, this.logger);

      const path = await storage.addRelayPath(
        chainIdA, nodeA, queryNodeA, chainIdB, nodeB, queryNodeB, chainTypeA, chainTypeB, link.endA.connectionID ?? link.endA.clientID, link.endB.connectionID ?? link.endB.clientID, version,
      );
      this.relayPaths = await storage.getRelayPaths();

      if (path) {
        // Seed heights before the link is visible to the relay loop so the
        // first query for this path is bounded, not a genesis scan.
        await this.seedInitialHeights(path.id, initHeightA, initHeightB);
        this.links.set(path.id, link);
        this.logger.info(`Added new relay path: ${path.chainIdA} (${path.chainTypeA}) <-> ${path.chainIdB} (${path.chainTypeB})`);
      }
    }
  }

  /**
   * Seed the initial relayed heights for a freshly created path.
   *
   * The client (v2) / channel (v1) has just been created, so no packets or
   * acks for this path can exist below the given heights. Persisting them as
   * the starting floor means the first relay loop queries `send_packet` /
   * `write_acknowledgement` events from the creation height rather than from
   * genesis, which is far cheaper on the RPC nodes / indexers. From the second
   * loop onward the heights advance to `currentHeight()` on their own, so this
   * only matters for the very first query.
   *
   * Only called for paths the relayer itself creates. Paths adopted via
   * `addExistingRelayPath` are intentionally left at 0 so any in-flight backlog
   * predating relayer startup is still picked up.
   */
  private async seedInitialHeights(
    pathId: number,
    heightA: number,
    heightB: number,
  ): Promise<void> {
    try {
      await storage.updateRelayedHeights(pathId, heightA, heightB, heightA, heightB);
      this.logger.info(`Seeded initial relayed heights for path ${pathId} to creation heights: A=${heightA}, B=${heightB}`);
    }
    catch (e) {
      this.logger.warn(`Failed to seed initial relayed heights for path ${pathId}; first relay loop will scan from genesis: ${e}`);
    }
  }

  async addMnemonic(
    mnemonic: string,
    chainId: string,
  ) {
    const entry = new Entry("mnemonic", chainId);
    entry.setPassword(mnemonic);
    this.logger.info(`Mnemonic added for chain ID: ${chainId}`);
  }

  async addGasPrice(
    chainId: string,
    gasPrice: string,
    gasDenom: string,
    gasAdjustment?: number,
    extensions?: ChainFeesExtensions,
  ) {
    const price = parseFloat(gasPrice);
    if (Number.isNaN(price)) {
      throw new Error(`Invalid gas price: ${gasPrice}`);
    }
    const maxDeposit = extensions?.maxDeposit;
    if (maxDeposit !== undefined && (!Number.isSafeInteger(maxDeposit) || maxDeposit <= 0)) {
      throw new Error(`Invalid maxDeposit extension: ${maxDeposit}`);
    }
    await storage.addChainFees(chainId, price, gasDenom, gasAdjustment, extensions);
    this.logger.info(`Gas price added for chain ID: ${chainId}, Price: ${gasPrice}, Denom: ${gasDenom}, Adjustment: ${gasAdjustment ?? 1.4}, Extensions: ${JSON.stringify(extensions ?? {
    })}`);
  }

  async addExistingRelayPath(
    chainIdA: string,
    nodeA: string,
    queryNodeA: string | undefined,
    chainIdB: string,
    nodeB: string,
    queryNodeB: string | undefined,
    chainTypeA: ChainType,
    chainTypeB: ChainType,
    clientIdA: string,
    clientIdB: string,
    version: number = 1,
  ) {
    await storage.addRelayPath(
      chainIdA, nodeA, queryNodeA, chainIdB, nodeB, queryNodeB, chainTypeA, chainTypeB, clientIdA, clientIdB, version,
    );
  }

  /**
   * Stores the settings of an Ethereum chain: its ICS26 router, beacon API
   * and, optionally, an RPC serving eth_getProof at finalized blocks.
   */
  async addEthereumChain(chainId: string, config: EthereumChainConfig) {
    const entries: Record<string, string> = {
      router: config.router,
      beacon: config.beacon,
    };
    if (config.proofRpc) {
      entries.proofRpc = config.proofRpc;
    }
    if (config.fromBlock !== undefined) {
      if (!/^\d+$/.test(config.fromBlock)) {
        throw new Error(`fromBlock must be a block number in decimal digits, not "${config.fromBlock}"`);
      }
      entries.fromBlock = config.fromBlock;
    }
    await storage.setChainConfig(chainId, entries);
  }

  /**
   * Stores the settings of an Arc chain: its ICS26 router and, optionally,
   * the RPCs serving arc_getCertificate and latest-block eth_getProof, and
   * the router's deployment block.
   */
  async addArcChain(chainId: string, config: ArcChainConfig) {
    const entries: Record<string, string> = {
      router: config.router,
    };
    if (config.certRpc) {
      entries.certRpc = config.certRpc;
    }
    if (config.proofRpc) {
      entries.proofRpc = config.proofRpc;
    }
    if (config.fromBlock !== undefined) {
      if (!/^\d+$/.test(config.fromBlock)) {
        throw new Error(`fromBlock must be a block number in decimal digits, not "${config.fromBlock}"`);
      }
      entries.fromBlock = config.fromBlock;
    }
    await storage.setChainConfig(chainId, entries);
  }

  // Connects an Ethereum or Arc chain, with its stored chain settings.
  private async connectEvmClient(chainId: string, chainType: ChainType, node: string): Promise<EthereumIbcClient> {
    const account = await getSigner(chainId, chainType) as Account;
    const config = await storage.getChainConfig(chainId);
    if (chainType === ChainType.Arc) {
      return ArcIbcClient.connectWithSigner(node, account, config as unknown as ArcChainConfig, {
        logger: this.logger,
      });
    }
    return EthereumIbcClient.connectWithSigner(node, account, config as unknown as EthereumChainConfig, {
      logger: this.logger,
    });
  }

  // Connects signing clients for both ends of a path.
  private async connectPathClients(path: RelayPaths): Promise<{
    clientA: TendermintIbcClient | GnoIbcClient | EthereumIbcClient
    clientB: TendermintIbcClient | GnoIbcClient | EthereumIbcClient
  }> {
    const prefixA = await getPrefix(path.chainTypeA, path.nodeA);
    const prefixB = await getPrefix(path.chainTypeB, path.nodeB);
    const signerA = await getSigner(path.chainIdA, path.chainTypeA, {
      prefix: prefixA,
    });
    const signerB = await getSigner(path.chainIdB, path.chainTypeB, {
      prefix: prefixB,
    });
    const feesA = isEvmChainType(path.chainTypeA) ? undefined : await storage.getChainFees(path.chainIdA);
    const feesB = isEvmChainType(path.chainTypeB) ? undefined : await storage.getChainFees(path.chainIdB);
    this.logger.info(`Using signer for chain ${path.chainIdA} with prefix ${prefixA}`);
    this.logger.info(`Using signer for chain ${path.chainIdB} with prefix ${prefixB}`);

    const clientA = isEvmChainType(path.chainTypeA)
      ? await this.connectEvmClient(path.chainIdA, path.chainTypeA, path.nodeA)
      : path.chainTypeA === ChainType.Cosmos
        ? await TendermintIbcClient.connectWithSigner(path.nodeA, signerA as OfflineSigner, {
          senderAddress: await getSenderAddress(signerA as OfflineSigner, path.chainIdA),
          logger: this.logger,
          gasPrice: GasPrice.fromString(feesA.gasPrice + feesA.gasDenom),
          gasAdjustment: feesA.gasAdjustment > 1 ? feesA.gasAdjustment : 1.4,
        })
        : await GnoIbcClient.connectWithSigner(path.nodeA, path.queryNodeA, signerA as GnoWallet, {
          senderAddress: (await (signerA as GnoWallet).getAddress()),
          addressPrefix: prefixA,
          logger: this.logger,
          gasPrice: GasPrice.fromString(feesA.gasPrice + feesA.gasDenom),
          gasAdjustment: feesA.gasAdjustment > 1.4 ? feesA.gasAdjustment : 2,
          maxDeposit: feesA.extensions?.maxDeposit,
        });
    const clientB = isEvmChainType(path.chainTypeB)
      ? await this.connectEvmClient(path.chainIdB, path.chainTypeB, path.nodeB)
      : path.chainTypeB === ChainType.Cosmos
        ? await TendermintIbcClient.connectWithSigner(path.nodeB, signerB as OfflineSigner, {
          senderAddress: await getSenderAddress(signerB as OfflineSigner, path.chainIdB),
          logger: this.logger,
          gasPrice: GasPrice.fromString(feesB.gasPrice + feesB.gasDenom),
          gasAdjustment: feesB.gasAdjustment > 1 ? feesB.gasAdjustment : 1.4,
        })
        : await GnoIbcClient.connectWithSigner(path.nodeB, path.queryNodeB, signerB as GnoWallet, {
          senderAddress: (await (signerB as GnoWallet).getAddress()),
          addressPrefix: prefixB,
          logger: this.logger,
          gasPrice: GasPrice.fromString(feesB.gasPrice + feesB.gasDenom),
          gasAdjustment: feesB.gasAdjustment > 1.4 ? feesB.gasAdjustment : 2,
          maxDeposit: feesB.extensions?.maxDeposit,
        });
    return {
      clientA,
      clientB,
    };
  }

  async sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async init() {
    try {
      this.relayPaths = await storage.getRelayPaths();
      if (this.relayPaths.length === 0) {
        this.logger.info("No relay paths found. Please add a relay path to start relaying messages.");
        return;
      }
      else {
        this.logger.info(`Found ${this.relayPaths.length} relay paths.`);
        this.relayedHeights = new Map<number, RelayedHeights>();
        for (let i = 0; i < this.relayPaths.length; i++) {
          if (this.links.has(this.relayPaths[i].id)) {
            continue;
          }
          const path = this.relayPaths[i];
          this.logger.info(`Relay Path: ${path.chainIdA} (${path.chainTypeA}) <-> ${path.chainIdB} (${path.chainTypeB})`);
          let relayedHeights = await storage.getRelayedHeights(path.id);
          if (!relayedHeights) {
            this.logger.info(`No relayed heights found for path ${path.id}. Initializing to zero.`);
            await storage.updateRelayedHeights(path.id, 0, 0, 0, 0);
            relayedHeights = {
              id: 0,
              relayPathId: path.id,
              packetHeightA: 0,
              packetHeightB: 0,
              ackHeightA: 0,
              ackHeightB: 0,
            };
            this.logger.info(`Initialized relayed heights for path ${path.id}:`, relayedHeights);
          }
          this.relayedHeights.set(path.id, relayedHeights);
          // A path that cannot be set up (e.g. its client is frozen) must not
          // keep the paths after it from being relayed.
          try {
            const {
              clientA, clientB,
            } = await this.connectPathClients(path);
            try {
              if (path.version === 1) {
                this.links.set(path.id, await Link.createWithExistingConnections(clientA, clientB, path.clientA, path.clientB, this.logger));
              }
              else {
                this.links.set(path.id, await LinkV2.createWithExistingClients(clientA, clientB, path.clientA, path.clientB, this.logger));
              }
            }
            catch (e) {
              clientA.disconnect();
              clientB.disconnect();
              throw e;
            }
          }
          catch (e) {
            this.logger.error(`Failed to set up relay path ${path.id}: ${getErrorMessage(e)}`);
          }
        };

        // Clean up links for paths that no longer exist in the database
        const activePathIds = new Set(this.relayPaths.map(p => p.id));
        for (const [id, link] of this.links.entries()) {
          if (!activePathIds.has(id)) {
            this.logger.info(`Removing stale link for path ${id}`);
            try {
              link.endA.client.disconnect();
            }
            catch { /* ignore */ }
            try {
              link.endB.client.disconnect();
            }
            catch { /* ignore */ }
            this.links.delete(id);
            this.relayedHeights.delete(id);
          }
        }
      }
    }
    catch (error) {
      this.logger.error("Failed to get relay paths:", error);
    }
  }

  /**
   * Submits the misbehaviour evidence the monitor has recorded. Runs before
   * relaying so a compromised client is frozen as soon as possible.
   */
  async processPendingMisbehaviour() {
    const pending = await storage.getMisbehaviourEvidence(MisbehaviourStatus.Pending);
    for (const evidence of pending) {
      const path = this.relayPaths.find(p => p.id === evidence.relayPathId);
      if (!path) {
        await storage.updateMisbehaviourEvidence(evidence.id, {
          status: MisbehaviourStatus.Failed,
          error: `Relay path ${evidence.relayPathId} not found`,
        });
        continue;
      }
      // The link may not exist: link setup fails when a client holds a
      // consensus state its counterparty never committed.
      const link = this.links.get(path.id);
      let clients: {
        clientA: BaseIbcClient
        clientB: BaseIbcClient
      };
      try {
        clients = link
          ? {
            clientA: link.endA.client,
            clientB: link.endB.client,
          }
          : await this.connectPathClients(path);
      }
      catch (e) {
        this.logger.error(`Cannot connect to relay path ${path.id} to submit misbehaviour evidence ${evidence.id}: ${getErrorMessage(e)}`);
        continue;
      }
      try {
        const host = evidence.side === "A" ? clients.clientA : clients.clientB;
        const source = evidence.side === "A" ? clients.clientB : clients.clientA;
        await processMisbehaviourEvidence(evidence, host, source, config.relay.misbehaviourMaxAttempts, this.logger);
      }
      finally {
        if (!link) {
          clients.clientA.disconnect();
          clients.clientB.disconnect();
        }
      }
    }
  }

  /**
   * @returns Why the link cannot be relayed (a frozen or expired client), or
   * undefined if both clients are active or their status is unknown
   */
  private async inactiveClient(link: Link | LinkV2): Promise<string | undefined> {
    for (const end of [link.endA, link.endB]) {
      try {
        const status = await end.client.getClientStatus(end.clientID);
        if (status === ClientStatus.Frozen || status === ClientStatus.Expired) {
          return `client ${end.clientID} on ${end.client.chainId} is ${status}`;
        }
      }
      catch (e) {
        this.logger.warn(`Could not check the status of client ${end.clientID} on ${end.client.chainId}: ${getErrorMessage(e)}`);
      }
    }
    return undefined;
  }

  async start() {
    this.running = true;
    this.logger.info("Starting relayer...");
    this.loopPromise = this.relayerLoop();
  }

  async stop() {
    this.running = false;
    this.logger.info("Stopping relayer...");
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
    for (const link of this.links.values()) {
      try {
        link.endA.client.disconnect();
      }
      catch (e) {
        this.logger.warn(`Failed to disconnect client A: ${e}`);
      }
      try {
        link.endB.client.disconnect();
      }
      catch (e) {
        this.logger.warn(`Failed to disconnect client B: ${e}`);
      }
    }
    this.links.clear();
    closeDB();
  }

  async relayerLoop(options = {
    poll: config.relay.pollInterval,
    maxAgeDest: config.relay.maxAgeDest,
    maxAgeSrc: config.relay.maxAgeSrc,
  }) {
    let consecutiveErrors = 0;
    while (this.running) {
      try {
        await this.init();
        await this.processPendingMisbehaviour();
        for (const [id, link] of this.links.entries()) {
          const inactive = await this.inactiveClient(link);
          if (inactive) {
            this.logger.warn(`Skipping relay path ${id}: ${inactive}`);
            continue;
          }
          this.logger.info(`Checking relay path ${id}...`);
          if (!this.relayedHeights) {
            this.relayedHeights = new Map<number, RelayedHeights>();
          }

          let relayedHeights = await storage.getRelayedHeights(id);
          if (!relayedHeights) {
            await storage.updateRelayedHeights(id, 0, 0, 0, 0);
            relayedHeights = {
              id: 0,
              relayPathId: id,
              packetHeightA: 0,
              packetHeightB: 0,
              ackHeightA: 0,
              ackHeightB: 0,
            };
            this.logger.info(`No relayed heights found for path ${id}. Initializing to zero.`);
          }
          this.relayedHeights.set(id, relayedHeights);
          let relayHeights = this.relayedHeights.get(id);
          if (relayHeights) {
            relayHeights = {
              ...relayHeights,
              ...await link.checkAndRelayPacketsAndAcks(
                relayHeights, config.relay.timeoutBlocks, config.relay.timeoutSeconds),
            };
            this.relayedHeights.set(id, relayHeights);
            await storage.updateRelayedHeights(id, relayHeights.packetHeightA, relayHeights.packetHeightB, relayHeights.ackHeightA, relayHeights.ackHeightB);
            this.logger.info(`Updated relay heights for path ${id}:`, relayHeights);
          }
          // Update client on dest chain (A) if stale — uses dest max age
          await link.updateClientIfStale("A", options.maxAgeDest);
          // Update client on src chain (B) if stale — uses src max age
          await link.updateClientIfStale("B", options.maxAgeSrc);
        }
        consecutiveErrors = 0;
      }
      catch (e) {
        consecutiveErrors++;
        console.trace();
        this.logger.error("Error in relayer loop: " + e, {
          error: e,
        });
        const backoff = Math.min(options.poll * Math.pow(2, consecutiveErrors), 60000);
        await this.sleep(backoff);
        continue;
      }
      await this.sleep(options.poll);
    }
  }

  relayMessage(message?: string) {
    // Placeholder for relaying a message
    this.emit("messageRelayed", message);
  }
}
