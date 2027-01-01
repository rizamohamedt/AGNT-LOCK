import { execFileSync, fork } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { AgentLockStateManager } from "../src/state-manager.js";

type Operation =
  | ["acquireLock", string, string, string]
  | ["releaseLock", string, string]
  | ["releaseAllLocks"]
  | ["getRepoState"];

let build: string;
const fixture = new URL("./fixtures/writer.mjs", import.meta.url);
let root: string;
const children = new Set<ReturnType<typeof fork>>();

beforeAll(() => {
  // A clean checkout need not have a dist/ directory.
  build = fs.mkdtempSync(path.resolve(".agentlock-build-"));
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "--noCheck", "--outDir", build]);
}, 30000);

beforeEach(() => {
  root = fs.mkdtempSync(path.resolve(".agentlock-process-"));
});

afterEach(async () => {
  await Promise.all([...children].map(child => new Promise<void>(resolve => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  })));
  fs.rmSync(root, { recursive: true, force: true });
});

afterAll(() => fs.rmSync(build, { recursive: true, force: true }));

function start<T extends Operation>(operation: T, mode: "hold" | "contend") {
  type Result = ReturnType<AgentLockStateManager[T[0]]>;
  const child = fork(fixture, [build, root, JSON.stringify(operation), mode], { execArgv: [] });
  children.add(child);
  let signal: (stage: string) => void;
  const stage = new Promise<string>(resolve => { signal = resolve; });
  const result = new Promise<Result>((resolve, reject) => {
    child.on("message", message => {
      if (typeof message === "string") signal(message);
      else {
        signal("finished");
        resolve((message as { result: Result }).result);
      }
    });
    child.once("error", reject);
    child.once("exit", (code, reason) => {
      children.delete(child);
      signal("exited");
      reject(new Error(`Writer exited before returning a result: ${reason ?? code}`));
    });
  });
  return { child, stage: Promise.race([stage, result]), result };
}

// No timing assumptions: resume only after the second process actually tries
// to enter the first process's critical section (or wrongly finishes early).
async function race(first: Operation, second: Operation) {
  const manager = new AgentLockStateManager(root);
  const writer = start(first, "hold");
  expect(await writer.stage).toBe("prepared");
  const contender = start(second, "contend");
  const stage = await contender.stage;
  const during = manager.getRepoState();
  fs.writeFileSync(path.join(root, "resume"), "");
  const [one, two] = await Promise.all([writer.result, contender.result]);
  expect(stage).toBe("contended");
  expect(fs.readdirSync(path.join(root, ".agentlock"))).toEqual(["state.json"]);
  return { during, one, two, after: manager.getRepoState() };
}

it("grants a contended path once and identifies the winner to the loser", async () => {
  const { during, one, two, after } = await race(
    ["acquireLock", "src/a.ts", "alex", "first"],
    ["acquireLock", "src/./a.ts", "sam", "second"]
  );
  expect(one).toMatchObject({ success: true });
  expect(two).toMatchObject({ success: false, blocked_by: { agent_name: "alex" } });
  expect(during.total_active_locks).toBe(0);
  expect(after.agents_active).toEqual(["alex"]);
  expect(after.recent_intents).toHaveLength(1);
});

it("retains both independent acquisitions and their history", async () => {
  const { one, two, after } = await race(
    ["acquireLock", "a.ts", "alex", "first"],
    ["acquireLock", "b.ts", "sam", "second"]
  );
  expect(one).toMatchObject({ success: true });
  expect(two).toMatchObject({ success: true });
  expect(after.agents_active).toEqual(["alex", "sam"]);
  expect(after.recent_intents.map(entry => entry.filepath)).toEqual(["a.ts", "b.ts"]);
});

it("allows a waiting agent to acquire a just-released path", async () => {
  new AgentLockStateManager(root).acquireLock("a.ts", "alex", "first");
  const { one, two, after } = await race(
    ["releaseLock", "a.ts", "alex"],
    ["acquireLock", "a.ts", "sam", "next"]
  );
  expect(one).toMatchObject({ success: true });
  expect(two).toMatchObject({ success: true });
  expect(after.agents_active).toEqual(["sam"]);
});

it("resets the entire committed snapshot, including a pending acquisition", async () => {
  new AgentLockStateManager(root).acquireLock("a.ts", "alex", "first");
  const { two, after } = await race(
    ["acquireLock", "b.ts", "sam", "second"],
    ["releaseAllLocks"]
  );
  expect(two).toMatchObject({ released: 2 });
  expect(after.active_locks).toEqual([]);
  expect(after.recent_intents.map(entry => entry.action))
    .toEqual(["acquire", "acquire", "release", "release"]);
});

it("serializes a release behind an in-flight acquisition", async () => {
  const { two, after } = await race(
    ["acquireLock", "a.ts", "alex", "first"],
    ["releaseLock", "a.ts", "alex"]
  );
  expect(two).toMatchObject({ success: true });
  expect(after.active_locks).toEqual([]);
  expect(after.recent_intents.map(entry => entry.action)).toEqual(["acquire", "release"]);
});

it("retains a new lock queued behind a reset", async () => {
  new AgentLockStateManager(root).acquireLock("old.ts", "alex", "first");
  const { one, two, after } = await race(
    ["releaseAllLocks"],
    ["acquireLock", "b.ts", "sam", "second"]
  );
  expect(one).toMatchObject({ released: 1 });
  expect(two).toMatchObject({ success: true });
  expect(after.agents_active).toEqual(["sam"]);
});

it("publishes one complete session when two processes initialize an empty repo", async () => {
  const first = start(["getRepoState"], "hold");
  expect(await first.stage).toBe("prepared");
  const second = start(["getRepoState"], "contend");
  expect(await second.stage).toBe("contended");
  expect(fs.existsSync(path.join(root, ".agentlock", "state.json"))).toBe(false);
  fs.writeFileSync(path.join(root, "resume"), "");
  const session = new AgentLockStateManager(root).getRepoState();
  expect(session.session_id).toBeTruthy();
  expect(await first.result).toEqual(session);
  expect(await second.result).toEqual(session);
});

it("recovers a killed writer once even when several processes are waiting", async () => {
  const manager = new AgentLockStateManager(root);
  manager.acquireLock("existing.ts", "owner", "keep");
  const writer = start(["acquireLock", "a.ts", "dead", "abandoned"], "hold");
  expect(await writer.stage).toBe("prepared");
  const waiting = ["sam", "alex", "mia", "lee"].map(agent =>
    start(["acquireLock", "a.ts", agent, "retry"], "contend")
  );
  for (const worker of waiting) expect(await worker.stage).toBe("contended");
  const exited = expect(writer.result).rejects.toThrow("Writer exited");
  writer.child.kill("SIGKILL");
  await exited;

  const results = await Promise.all(waiting.map(worker => worker.result));
  const state = manager.getRepoState();
  expect(state.active_locks.map(lock => lock.filepath)).toEqual(["existing.ts", "a.ts"]);
  const winner = state.active_locks[1];
  expect(winner.agent_name).not.toBe("dead");
  expect(results.filter(result => result.success)).toHaveLength(1);
  for (const result of results) {
    expect(result).toMatchObject(result.success
      ? { success: true, lock: winner }
      : { success: false, blocked_by: winner });
  }
  expect(state.recent_intents).toHaveLength(2);
  expect(fs.readdirSync(path.join(root, ".agentlock"))).toEqual(["state.json"]);
});
