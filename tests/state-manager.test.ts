import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { withWriterLock } from "../src/writer-lock.js";
import { AgentLockStateManager } from "../src/state-manager.js";

// ─── Test Helpers ────────────────────────────────────────────────────────────

const TEST_DIR = path.join(process.cwd(), ".agentlock-test-" + Date.now());

function createManager(): AgentLockStateManager {
  return new AgentLockStateManager(TEST_DIR);
}

function cleanup(): void {
  const stateDir = path.join(TEST_DIR, ".agentlock");
  if (fs.existsSync(stateDir)) {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
  if (fs.existsSync(TEST_DIR)) {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  }
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("AgentLockStateManager", () => {
  beforeEach(() => {
    if (!fs.existsSync(TEST_DIR)) {
      fs.mkdirSync(TEST_DIR, { recursive: true });
    }
  });

  afterEach(() => {
    cleanup();
  });

  // ─── Test 1: Acquire Lock Successfully ──────────────────────────────────

  describe("acquire_lock", () => {
    it("should successfully acquire a lock on an unlocked file", () => {
      const manager = createManager();
      const result = manager.acquireLock(
        "src/index.ts",
        "claude-code",
        "Refactoring the main entry point"
      );

      expect(result.success).toBe(true);
      expect(result.lock).toBeDefined();
      expect(result.lock!.filepath).toBe("src/index.ts");
      expect(result.lock!.agent_name).toBe("claude-code");
      expect(result.lock!.intent).toBe("Refactoring the main entry point");
      expect(result.message).toContain("Lock acquired");
    });

    // ─── Test 2: Block Lock on Already-Locked File ──────────────────────

    it("should block a second agent from acquiring a lock on an already-locked file", () => {
      const manager = createManager();

      // First agent acquires the lock
      const first = manager.acquireLock(
        "src/auth.ts",
        "claude-code",
        "Refactoring auth middleware"
      );
      expect(first.success).toBe(true);

      // Second agent tries to lock the same file
      const second = manager.acquireLock(
        "src/auth.ts",
        "aider",
        "Adding new auth routes"
      );

      expect(second.success).toBe(false);
      expect(second.message).toContain("BLOCKED");
      expect(second.blocked_by).toBeDefined();
      expect(second.blocked_by!.agent_name).toBe("claude-code");
      expect(second.blocked_by!.intent).toBe("Refactoring auth middleware");
    });

    // ─── Test 3: Same Agent Can Re-acquire Its Own Lock ─────────────────

    it("should allow the same agent to re-acquire its own lock", () => {
      const manager = createManager();

      const first = manager.acquireLock(
        "src/config.ts",
        "roo-code",
        "Updating config defaults"
      );
      expect(first.success).toBe(true);

      const second = manager.acquireLock(
        "src/config.ts",
        "roo-code",
        "Updating config defaults with new env vars"
      );
      expect(second.success).toBe(true);
      expect(second.lock!.intent).toBe(
        "Updating config defaults with new env vars"
      );
    });
  });

  // ─── Test 4: Release Lock Successfully ──────────────────────────────────

  describe("release_lock", () => {
    it("should successfully release a lock and free the file", () => {
      const manager = createManager();

      // Acquire then release
      manager.acquireLock("src/utils.ts", "aider", "Adding utility functions");
      const release = manager.releaseLock("src/utils.ts");

      expect(release.success).toBe(true);
      expect(release.message).toContain("Lock released");
      expect(release.lock).toBeDefined();
      expect(release.lock!.agent_name).toBe("aider");

      // Now another agent should be able to lock it
      const newLock = manager.acquireLock(
        "src/utils.ts",
        "claude-code",
        "Refactoring utilities"
      );
      expect(newLock.success).toBe(true);
    });

    // ─── Test 5: Cannot Release Non-existent Lock ───────────────────────

    it("should fail when releasing a file that is not locked", () => {
      const manager = createManager();
      const result = manager.releaseLock("src/nonexistent.ts");

      expect(result.success).toBe(false);
      expect(result.message).toContain("No active lock found");
    });

    // ─── Test 6: Cannot Release Another Agent's Lock ────────────────────

    it("should prevent an agent from releasing another agent's lock", () => {
      const manager = createManager();

      manager.acquireLock(
        "src/server.ts",
        "claude-code",
        "Updating server config"
      );

      const result = manager.releaseLock("src/server.ts", "aider");

      expect(result.success).toBe(false);
      expect(result.message).toContain("Cannot release lock");
      expect(result.blocked_by).toBeDefined();
      expect(result.blocked_by!.agent_name).toBe("claude-code");
    });
  });

  // ─── Test 7: Get Repo State ─────────────────────────────────────────────

  describe("get_repo_state", () => {
    it("observes another manager's changes without rewriting the state file", () => {
      const reader = createManager();
      const writer = createManager();
      const file = path.join(TEST_DIR, ".agentlock", "state.json");
      const { lock } = writer.acquireLock("a.ts", "writer", "Edit A");
      fs.utimesSync(file, 1, 1);
      const modified = fs.statSync(file).mtimeMs;

      expect(reader.getRepoState().active_locks).toEqual([lock]);
      expect(fs.statSync(file).mtimeMs).toBe(modified);
      expect(writer.releaseLock("a.ts", "writer").success).toBe(true);
      expect(reader.getRepoState().active_locks).toEqual([]);
      const { recent_intents } = createManager().getRepoState();
      expect(recent_intents.map((entry) => entry.action)).toEqual(["acquire", "release"]);
    });

    it("does not replace unreadable state with an empty session", () => {
      const reader = createManager();
      const file = path.join(TEST_DIR, ".agentlock", "state.json");
      fs.writeFileSync(file, "{");

      expect(() => reader.getRepoState()).toThrow(SyntaxError);
      expect(() => createManager().acquireLock("a.ts", "sam", "Edit A")).toThrow(SyntaxError);
      expect(fs.readFileSync(file, "utf8")).toBe("{");
    });

    it("should return accurate repo state with active locks and agents", () => {
      const manager = createManager();

      manager.acquireLock("src/a.ts", "claude-code", "Working on A");
      manager.acquireLock("src/b.ts", "aider", "Working on B");
      manager.acquireLock("src/c.ts", "roo-code", "Working on C");

      const state = manager.getRepoState();

      expect(state.total_active_locks).toBe(3);
      expect(state.agents_active).toHaveLength(3);
      expect(state.agents_active).toContain("claude-code");
      expect(state.agents_active).toContain("aider");
      expect(state.agents_active).toContain("roo-code");
      expect(state.active_locks).toHaveLength(3);
      expect(state.recent_intents.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe("managers sharing a repository", () => {
    it("checks ownership and preserves unrelated locks across successive writes", () => {
      const first = createManager();
      const second = createManager();
      first.acquireLock("a.ts", "alex", "Edit A");
      const conflict = second.acquireLock("a.ts", "sam", "Replace A");
      expect(conflict.blocked_by?.agent_name).toBe("alex");

      second.acquireLock("b.ts", "sam", "Edit B");
      expect(first.releaseLock("a.ts", "alex").success).toBe(true);
      expect(second.getRepoState().agents_active).toEqual(["sam"]);
      expect(first.releaseAllLocks().released).toBe(1);
      expect(second.getRepoState().total_active_locks).toBe(0);
    });
  });

  describe("writer cleanup", () => {
    it("keeps the saved state and releases the writer after an exception", () => {
      const manager = createManager();
      manager.acquireLock("a.ts", "alex", "first");
      const file = path.join(TEST_DIR, ".agentlock", "state.json");
      const before = fs.readFileSync(file, "utf8");
      expect(() => withWriterLock(file, (temp) => {
        fs.writeFileSync(temp, "partial");
        throw new Error("interrupted save");
      })).toThrow("interrupted save");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(fs.readdirSync(path.dirname(file))).toEqual(["state.json"]);
      expect(manager.releaseLock("a.ts", "alex").success).toBe(true);
    });

    it("times out without stealing a live writer or changing its snapshot", () => {
      const manager = createManager();
      const file = path.join(TEST_DIR, ".agentlock", "state.json");
      withWriterLock(file, (temp) => {
        const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(6000);
        try {
          expect(() => manager.acquireLock("a.ts", "sam", "second")).toThrow(/Timed out/);
        } finally {
          clock.mockRestore();
        }
        expect(fs.existsSync(path.dirname(temp))).toBe(true);
        expect(manager.getRepoState().total_active_locks).toBe(0);
      });
      expect(fs.readdirSync(path.dirname(file))).toEqual(["state.json"]);
      expect(manager.acquireLock("a.ts", "alex", "first").success).toBe(true);
    });

    it("leaves the last committed state unchanged after failed ownership checks", () => {
      const manager = createManager();
      manager.acquireLock("a.ts", "alex", "first");
      const file = path.join(TEST_DIR, ".agentlock", "state.json");
      fs.utimesSync(file, 1, 1);
      const before = fs.statSync(file).mtimeMs;
      expect(manager.releaseLock("a.ts", "sam").success).toBe(false);
      expect(manager.acquireLock("a.ts", "sam", "second").success).toBe(false);
      expect(fs.statSync(file).mtimeMs).toBe(before);
      expect(manager.getRepoState().recent_intents).toHaveLength(1);
    });
  });

  // ─── Test 8: Force Release All ──────────────────────────────────────────

  describe("force_release_all", () => {
    it("should release all active locks at once", () => {
      const manager = createManager();

      manager.acquireLock("src/x.ts", "agent-1", "Task X");
      manager.acquireLock("src/y.ts", "agent-2", "Task Y");
      manager.acquireLock("src/z.ts", "agent-3", "Task Z");

      const result = manager.releaseAllLocks();

      expect(result.released).toBe(3);
      expect(result.message).toContain("Force-released 3 lock(s)");

      // Verify state is clean
      const state = manager.getRepoState();
      expect(state.total_active_locks).toBe(0);
      expect(state.agents_active).toHaveLength(0);
    });
  });

  // ─── Test 9: Lock Expiry ────────────────────────────────────────────────

  describe("lock expiry", () => {
    it("shows expiry without writing and records it once on the next change", () => {
      vi.useFakeTimers();
      try {
        const writer = createManager();
        const reader = createManager();
        const { lock } = writer.acquireLock("a.ts", "alex", "Edit A", 1000);
        const file = path.join(TEST_DIR, ".agentlock", "state.json");
        const original = fs.readFileSync(file, "utf8");

        vi.advanceTimersByTime(1500);
        const expired = reader.getRepoState();
        expect(expired.active_locks).toEqual([]);
        expect(expired.recent_intents.at(-1)).toMatchObject({
          action: "release",
          timestamp: lock!.expires_at,
        });
        vi.advanceTimersByTime(1000);
        expect(reader.getRepoState()).toEqual(expired);
        expect(fs.readFileSync(file, "utf8")).toBe(original);

        expect(writer.acquireLock("a.ts", "sam", "Edit A").success).toBe(true);
        const saved = reader.getRepoState();
        expect(saved.recent_intents.map((entry) => entry.action))
          .toEqual(["acquire", "release", "acquire"]);
        expect(saved.agents_active).toEqual(["sam"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("refreshes the expiry when the same owner renews a lock", () => {
      vi.useFakeTimers();
      try {
        const manager = createManager();
        manager.acquireLock("src/a.ts", "alex", "first", 1000);
        vi.advanceTimersByTime(750);
        manager.acquireLock("src/a.ts", "alex", "renewed", 1000);
        vi.advanceTimersByTime(500);
        expect(manager.acquireLock("src/a.ts", "sam", "next").blocked_by?.intent)
          .toBe("renewed");
        vi.advanceTimersByTime(501);
        expect(manager.acquireLock("src/a.ts", "sam", "next").success).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
