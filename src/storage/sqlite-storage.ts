import config from "../config/index.js";
import {
  ChainFees,
  ChainFeesExtensions,
  ChainType,
  MisbehaviourEvidence,
  MisbehaviourEvidenceUpdate,
  MisbehaviourStatus,
  NewMisbehaviourEvidence,
  PathSide,
  RelayedHeights,
  RelayPaths,
} from "../types/index.js";
import {
  openDB,
} from "./sqlite.js";
import {
  IStorage,
} from "./storage-interface.js";

/**
 * Type guard for RelayedHeights database result.
 */
function isRelayedHeights(obj: unknown): obj is RelayedHeights {
  return (
    obj !== null
    && typeof obj === "object"
    && "id" in obj
    && "relayPathId" in obj
    && "packetHeightA" in obj
    && "packetHeightB" in obj
    && "ackHeightA" in obj
    && "ackHeightB" in obj
  );
}

/**
 * Type guard for RelayPaths database result.
 */
function isRelayPaths(obj: unknown): obj is RelayPaths {
  return (
    obj !== null
    && typeof obj === "object"
    && "id" in obj
    && "chainIdA" in obj
    && "chainIdB" in obj
    && "clientA" in obj
    && "clientB" in obj
    && "version" in obj
  );
}

/**
 * Type guard for ChainFees database result.
 */
function isChainFees(obj: unknown): obj is ChainFees {
  return (
    obj !== null
    && typeof obj === "object"
    && "id" in obj
    && "chainId" in obj
    && "gasPrice" in obj
    && "gasDenom" in obj
    && ("gasAdjustment" in obj || true)
  );
}

const UPDATABLE_EVIDENCE_FIELDS = ["status", "attempts", "txHash", "error"] as const satisfies readonly (keyof MisbehaviourEvidenceUpdate)[];

/**
 * Type guard for MisbehaviourEvidence database result.
 */
function isMisbehaviourEvidence(obj: unknown): obj is MisbehaviourEvidence {
  return (
    obj !== null
    && typeof obj === "object"
    && "id" in obj
    && "relayPathId" in obj
    && "side" in obj
    && "clientId" in obj
    && "revisionHeight" in obj
    && "status" in obj
  );
}

/**
 * SQLite-based storage implementation for Node.js environments.
 * Uses better-sqlite3 for synchronous database operations.
 */
export class SQLiteStorage implements IStorage {
  private dbPath: string;

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? config.database.file;
  }

  async addChainFees(chainId: string, gasPrice: number, gasDenom: string, gasAdjustment: number = 1.4, extensions?: ChainFeesExtensions): Promise<ChainFees> {
    const db = await openDB(this.dbPath);
    await db.prepare("INSERT INTO chainFees (chainId, gasPrice, gasDenom, gasAdjustment, extensions) VALUES (?, ?, ?, ?, ?)")
      .run([chainId, gasPrice, gasDenom, gasAdjustment, extensions === undefined ? null : JSON.stringify(extensions)]);
    return this.getChainFees(chainId);
  }

  async getChainFees(chainId: string): Promise<ChainFees> {
    const db = await openDB(this.dbPath);
    const res = await db.prepare("SELECT * FROM chainFees WHERE chainId = ?").get([chainId]);
    if (!isChainFees(res)) {
      throw new Error(`Chain fees not found for chain ID: ${chainId}`);
    }
    // extensions is stored as a JSON string (or NULL)
    const {
      extensions, ...fees
    } = res as Omit<ChainFees, "extensions"> & {
      extensions: string | null
    };
    return extensions === null
      ? fees
      : {
        ...fees,
        extensions: JSON.parse(extensions) as ChainFeesExtensions,
      };
  }

  async setChainConfig(chainId: string, config: Record<string, string>): Promise<void> {
    const db = await openDB(this.dbPath);
    await db.prepare("INSERT INTO chainConfigs (chainId, config) VALUES (?, ?)").run([chainId, JSON.stringify(config)]);
  }

  async getChainConfig(chainId: string): Promise<Record<string, string>> {
    const db = await openDB(this.dbPath);
    const res = await db.prepare("SELECT config FROM chainConfigs WHERE chainId = ?").get([chainId]) as {
      config: string
    } | undefined;
    if (!res) {
      throw new Error(`Chain config not found for chain ID: ${chainId}`);
    }
    return JSON.parse(res.config) as Record<string, string>;
  }

  async updateRelayedHeights(
    pathId: number,
    packetHeightA: number,
    packetHeightB: number,
    ackHeightA: number,
    ackHeightB: number,
  ): Promise<void> {
    const height = await this.getRelayedHeights(pathId);
    if (!height) {
      throw new Error(`Relayed heights not found for path ID: ${pathId}`);
    }

    const db = await openDB(this.dbPath);
    const result = db.prepare(
      "UPDATE relayedHeights SET packetHeightA = ?, packetHeightB = ?, ackHeightA = ?, ackHeightB = ? WHERE id = ?",
    ).run(packetHeightA, packetHeightB, ackHeightA, ackHeightB, height.id);
    if (result.changes === 0) {
      throw new Error(`Failed to update relayed heights for path ID: ${pathId} (no rows affected)`);
    }
  }

  async getRelayedHeights(pathId: number): Promise<RelayedHeights> {
    const db = await openDB(this.dbPath);
    const res = await db.prepare("SELECT * FROM relayedHeights WHERE relayPathId = ?").get([pathId]);
    if (isRelayedHeights(res)) {
      return res;
    }
    // Initialize if not found
    await db.prepare(
      "INSERT INTO relayedHeights (packetHeightA, packetHeightB, ackHeightA, ackHeightB, relayPathId) VALUES (?, ?, ?, ?, ?)",
    ).run([0, 0, 0, 0, pathId]);
    const inserted = await db.prepare("SELECT * FROM relayedHeights WHERE relayPathId = ?").get([pathId]);
    if (!isRelayedHeights(inserted)) {
      throw new Error(`Failed to initialize relayed heights for path ${pathId}`);
    }
    return inserted;
  }

  async addRelayPath(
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
  ): Promise<RelayPaths | undefined> {
    const db = await openDB(this.dbPath);
    await db.prepare(
      "INSERT INTO relayPaths (chainIdA, nodeA, queryNodeA, chainIdB, nodeB, queryNodeB, chainTypeA, chainTypeB, clientA, clientB, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run([chainIdA, nodeA, queryNodeA, chainIdB, nodeB, queryNodeB, chainTypeA, chainTypeB, clientIdA, clientIdB, version]);
    return this.getRelayPath(chainIdA, chainIdB, clientIdA, clientIdB, version);
  }

  async getRelayPath(
    chainIdA: string,
    chainIdB: string,
    clientIdA: string,
    clientIdB: string,
    version: number,
  ): Promise<RelayPaths | undefined> {
    const db = await openDB(this.dbPath);
    const res = await db.prepare(
      "SELECT * FROM relayPaths WHERE chainIdA = ? AND chainIdB = ? AND clientA = ? AND clientB = ? AND version = ?",
    ).get([chainIdA, chainIdB, clientIdA, clientIdB, version]);
    if (res === undefined) {
      return undefined;
    }
    if (!isRelayPaths(res)) {
      throw new Error(`Invalid relay path data for chain ${chainIdA} <-> ${chainIdB}`);
    }
    return res;
  }

  async getRelayPaths(): Promise<RelayPaths[]> {
    const db = await openDB(this.dbPath);
    const results = await db.prepare("SELECT * FROM relayPaths ORDER BY id ASC").all();
    return results.filter(isRelayPaths);
  }

  async addMisbehaviourEvidence(evidence: NewMisbehaviourEvidence): Promise<MisbehaviourEvidence> {
    const db = await openDB(this.dbPath);
    const now = Date.now();
    db.prepare(
      `INSERT OR IGNORE INTO misbehaviourEvidence (relayPathId, side, hostChainId, clientId, revisionNumber, revisionHeight, trustedRevisionHeight, kind, conflictingHeader, conflictingHeaderTypeUrl, status, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      evidence.relayPathId, evidence.side, evidence.hostChainId, evidence.clientId, evidence.revisionNumber, evidence.revisionHeight,
      evidence.trustedRevisionHeight, evidence.kind, evidence.conflictingHeader, evidence.conflictingHeaderTypeUrl, evidence.status, now, now,
    );
    const res = db.prepare(
      "SELECT * FROM misbehaviourEvidence WHERE hostChainId = ? AND clientId = ? AND revisionNumber = ? AND revisionHeight = ?",
    ).get(evidence.hostChainId, evidence.clientId, evidence.revisionNumber, evidence.revisionHeight);
    if (!isMisbehaviourEvidence(res)) {
      throw new Error(`Failed to store misbehaviour evidence for client ${evidence.clientId} on ${evidence.hostChainId}`);
    }
    return res;
  }

  async getMisbehaviourEvidence(status?: MisbehaviourStatus): Promise<MisbehaviourEvidence[]> {
    const db = await openDB(this.dbPath);
    const results = status === undefined
      ? db.prepare("SELECT * FROM misbehaviourEvidence ORDER BY id ASC").all()
      : db.prepare("SELECT * FROM misbehaviourEvidence WHERE status = ? ORDER BY id ASC").all(status);
    return results.filter(isMisbehaviourEvidence);
  }

  async updateMisbehaviourEvidence(id: number, update: MisbehaviourEvidenceUpdate): Promise<void> {
    const db = await openDB(this.dbPath);
    const fields = UPDATABLE_EVIDENCE_FIELDS
      .filter(key => update[key] !== undefined)
      .map(key => [key, update[key]] as const);
    const assignments = [...fields.map(([key]) => `${key} = ?`), "updatedAt = ?"].join(", ");
    const result = db.prepare(`UPDATE misbehaviourEvidence SET ${assignments} WHERE id = ?`)
      .run(...fields.map(([, value]) => value), Date.now(), id);
    if (result.changes === 0) {
      throw new Error(`Misbehaviour evidence not found: ${id}`);
    }
  }

  async getMonitorCursor(pathId: number, side: PathSide): Promise<number> {
    const db = await openDB(this.dbPath);
    const res = db.prepare("SELECT lastCheckedRevisionHeight FROM monitorCursors WHERE relayPathId = ? AND side = ?")
      .get(pathId, side) as {
        lastCheckedRevisionHeight: number
      } | undefined;
    return res?.lastCheckedRevisionHeight ?? 0;
  }

  async setMonitorCursor(pathId: number, side: PathSide, revisionHeight: number): Promise<void> {
    const db = await openDB(this.dbPath);
    db.prepare(
      `INSERT INTO monitorCursors (relayPathId, side, lastCheckedRevisionHeight) VALUES (?, ?, ?)
       ON CONFLICT (relayPathId, side) DO UPDATE SET lastCheckedRevisionHeight = excluded.lastCheckedRevisionHeight`,
    ).run(pathId, side, revisionHeight);
  }
}
