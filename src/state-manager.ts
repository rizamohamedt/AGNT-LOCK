import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface FileLock {
  filepath: string;
  agent_name: string;
  intent: string;
  acquired_at: string;
  expires_at: string;
}

export interface IntentEntry {
  agent_name: string;
  filepath: string;
  intent: string;
  action: "acquire" | "release";
  timestamp: string;
}

export interface AgentLockState {
  version: string;
  active_locks: Record<string, FileLock>;
  intent_log: IntentEntry[];
  session_id: string;
}

export interface LockResult {
  success: boolean;
  message: string;
  lock?: FileLock;
  blocked_by?: FileLock;
}

export interface RepoState {
  session_id: string;
  total_active_locks: number;
  active_locks: FileLock[];
  recent_intents: IntentEntry[];
  agents_active: string[];
}

// ─── Constants ───────────────────────────────────────────────────────────────

const STATE_DIR = ".agentlock";
const STATE_FILE = "state.json";
const DEFAULT_LOCK_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_INTENT_LOG_SIZE = 500;

// ─── State Manager ──────────────────────────────────────────────────────────

export class AgentLockStateManager {
  private readonly statePath: string;

  constructor(repoRoot?: string) {
    const root = repoRoot ?? process.cwd();
    const stateDir = path.join(root, STATE_DIR);
    this.statePath = path.join(stateDir, STATE_FILE);

    fs.mkdirSync(stateDir, { recursive: true });
    if (!fs.existsSync(this.statePath)) {
      this.initializeState();
    }
  }

  // ─── Persistence ────────────────────────────────────────────────────────

  private initializeState(): void {
    const state: AgentLockState = {
      version: "1.0.0",
      active_locks: {},
      intent_log: [],
      session_id: this.generateSessionId(),
    };
    try {
      fs.writeFileSync(this.statePath, JSON.stringify(state, null, 2), { flag: "wx" });
    } catch (error) {
      // A second manager may have created the session first.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  private loadState(): AgentLockState {
    // Never replace unreadable state with an empty session.
    const state = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as AgentLockState;
    this.purgeExpiredLocks(state);
    return state;
  }

  private persist(state: AgentLockState): void {
    // Readers should see a complete snapshot while another manager saves.
    const temp = `${this.statePath}.${randomUUID()}.tmp`;
    const mode = fs.statSync(this.statePath).mode & 0o777;
    try {
      fs.writeFileSync(temp, JSON.stringify(state, null, 2), { flag: "wx", mode });
      fs.renameSync(temp, this.statePath);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  }

  private generateSessionId(): string {
    const now = new Date();
    const dateStr = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const rand = Math.random().toString(36).substring(2, 8);
    return `session_${dateStr}_${rand}`;
  }

  // ─── Lock Expiry ───────────────────────────────────────────────────────

  private purgeExpiredLocks(state: AgentLockState): void {
    const now = new Date().toISOString();
    const expired: string[] = [];

    for (const [filepath, lock] of Object.entries(state.active_locks)) {
      if (lock.expires_at < now) {
        expired.push(filepath);
      }
    }

    for (const filepath of expired) {
      const lock = state.active_locks[filepath];
      // Log the expiry as a release
      state.intent_log.push({
        agent_name: lock.agent_name,
        filepath,
        intent: `[AUTO-EXPIRED] ${lock.intent}`,
        action: "release",
        timestamp: lock.expires_at,
      });
      delete state.active_locks[filepath];
    }

    // Trim intent log
    if (state.intent_log.length > MAX_INTENT_LOG_SIZE) {
      state.intent_log = state.intent_log.slice(-MAX_INTENT_LOG_SIZE);
    }
  }

  // ─── Core Operations ──────────────────────────────────────────────────

  /**
   * Acquire a lock on a file for a specific agent.
   * Returns success if the file is unlocked or already locked by the same agent.
   * Returns failure with blocker info if locked by another agent.
   */
  acquireLock(
    filepath: string,
    agentName: string,
    intent: string,
    ttlMs: number = DEFAULT_LOCK_TTL_MS
  ): LockResult {
    const state = this.loadState();

    const normalizedPath = path.normalize(filepath);
    const existing = state.active_locks[normalizedPath];

    // Check if already locked by another agent
    if (existing && existing.agent_name !== agentName) {
      return {
        success: false,
        message: `🔒 BLOCKED: File "${normalizedPath}" is locked by agent "${existing.agent_name}" since ${existing.acquired_at}. Intent: "${existing.intent}"`,
        blocked_by: existing,
      };
    }

    // Create or update the lock
    const now = new Date();
    const lock: FileLock = {
      filepath: normalizedPath,
      agent_name: agentName,
      intent,
      acquired_at: now.toISOString(),
      expires_at: new Date(now.getTime() + ttlMs).toISOString(),
    };

    state.active_locks[normalizedPath] = lock;

    // Log the intent
    state.intent_log.push({
      agent_name: agentName,
      filepath: normalizedPath,
      intent,
      action: "acquire",
      timestamp: now.toISOString(),
    });

    // Trim intent log
    if (state.intent_log.length > MAX_INTENT_LOG_SIZE) {
      state.intent_log = state.intent_log.slice(
        -MAX_INTENT_LOG_SIZE
      );
    }

    this.persist(state);

    return {
      success: true,
      message: `✅ Lock acquired on "${normalizedPath}" by "${agentName}". Expires at ${lock.expires_at}.`,
      lock,
    };
  }

  /**
   * Release a lock on a file. Commits the intent to session history.
   */
  releaseLock(filepath: string, agentName?: string): LockResult {
    const state = this.loadState();

    const normalizedPath = path.normalize(filepath);
    const existing = state.active_locks[normalizedPath];

    if (!existing) {
      return {
        success: false,
        message: `⚠️ No active lock found on "${normalizedPath}".`,
      };
    }

    // If agent_name is provided, verify ownership
    if (agentName && existing.agent_name !== agentName) {
      return {
        success: false,
        message: `🚫 Cannot release lock on "${normalizedPath}": locked by "${existing.agent_name}", not "${agentName}".`,
        blocked_by: existing,
      };
    }

    // Log the release
    state.intent_log.push({
      agent_name: existing.agent_name,
      filepath: normalizedPath,
      intent: `[COMPLETED] ${existing.intent}`,
      action: "release",
      timestamp: new Date().toISOString(),
    });

    // Remove the lock
    delete state.active_locks[normalizedPath];

    // Trim intent log
    if (state.intent_log.length > MAX_INTENT_LOG_SIZE) {
      state.intent_log = state.intent_log.slice(
        -MAX_INTENT_LOG_SIZE
      );
    }

    this.persist(state);

    return {
      success: true,
      message: `🔓 Lock released on "${normalizedPath}" (was held by "${existing.agent_name}").`,
      lock: existing,
    };
  }

  /**
   * Get the full repository coordination state.
   */
  getRepoState(): RepoState {
    const state = this.loadState();

    const locks = Object.values(state.active_locks);
    const agents = [...new Set(locks.map((l) => l.agent_name))];
    const recentIntents = state.intent_log.slice(-20);

    return {
      session_id: state.session_id,
      total_active_locks: locks.length,
      active_locks: locks,
      recent_intents: recentIntents,
      agents_active: agents,
    };
  }

  /**
   * Force-release all locks (emergency reset).
   */
  releaseAllLocks(): { released: number; message: string } {
    const state = this.loadState();
    const count = Object.keys(state.active_locks).length;
    const now = new Date().toISOString();

    for (const [filepath, lock] of Object.entries(state.active_locks)) {
      state.intent_log.push({
        agent_name: lock.agent_name,
        filepath,
        intent: `[FORCE-RELEASED] ${lock.intent}`,
        action: "release",
        timestamp: now,
      });
    }

    state.active_locks = {};
    this.persist(state);

    return {
      released: count,
      message: `🧹 Force-released ${count} lock(s). All files are now unlocked.`,
    };
  }
}
