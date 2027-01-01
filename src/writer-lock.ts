import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";

const WAIT_MS = 5000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function release(directory: string, owner?: string): void {
  // Only remove the observed generation. Another contender may already have
  // reclaimed it and published a different, nonempty directory in its place.
  if (owner) fs.rmSync(path.join(directory, owner), { recursive: true, force: true });
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
  }
}

function recover(directory: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if (code(error) === "ENOENT") return;
    throw error;
  }
  if (!entries.length) return release(directory);

  const [owner] = entries;
  const match = /^([1-9]\d*)-([0-9a-f-]{36})$/.exec(owner);
  if (entries.length !== 1 || !match) throw new Error(`Invalid writer lock: ${directory}`);

  // A slow writer still owns its transaction. Only a confirmed dead local
  // process can be reclaimed, never a live writer with an old timestamp.
  try {
    process.kill(Number(match[1]), 0);
  } catch (error) {
    if (code(error) === "ESRCH") release(directory, owner);
    else if (code(error) !== "EPERM") throw error;
  }
}

/** Serialize synchronous read/modify/replace operations on a local filesystem. */
export function withWriterLock<T>(statePath: string, run: (temp: string) => T): T {
  const directory = statePath + ".lock";
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = `${directory}.${owner}`;
  fs.mkdirSync(candidate);
  try {
    // Publish ownership in one rename. A nonempty directory cannot be
    // replaced, so contenders cannot both enter or see a half-written PID.
    fs.mkdirSync(path.join(candidate, owner));
    const deadline = performance.now() + WAIT_MS;
    for (;;) {
      try {
        fs.renameSync(candidate, directory);
        break;
      } catch (error) {
        const busy = code(error) === "ENOTEMPTY" || code(error) === "EEXIST" ||
          (process.platform === "win32" && code(error) === "EPERM" && fs.existsSync(directory));
        if (!busy) throw error;
      }
      if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${directory}`);
      recover(directory);
      Atomics.wait(sleeper, 0, 0, 10);
    }
  } catch (error) {
    fs.rmSync(candidate, { recursive: true, force: true });
    throw error;
  }

  try {
    return run(path.join(directory, owner, "state.tmp"));
  } finally {
    release(directory, owner);
  }
}
