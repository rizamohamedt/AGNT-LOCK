// Exercise the compiled manager in its own process. Pause the first writer at
// the last possible point before publication, with its snapshot already built.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [build, root, operation, mode] = process.argv.slice(2);
const state = join(root, ".agentlock", "state.json");
const rename = fs.renameSync;
let reported = false;

fs.renameSync = (from, to) => {
  if (mode === "hold" && to === state && !reported) {
    reported = true;
    process.send("prepared");
    const deadline = performance.now() + 15000;
    const gate = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(join(root, "resume"))) {
      if (performance.now() > deadline) throw new Error("Parent never released the writer");
      Atomics.wait(gate, 0, 0, 5);
    }
  }
  try {
    rename(from, to);
  } catch (error) {
    if (mode === "contend" && !reported && to === state + ".lock") {
      reported = true;
      process.send("contended");
    }
    throw error;
  }
};
syncBuiltinESMExports();

const { AgentLockStateManager } = await import(pathToFileURL(join(build, "state-manager.js")));
const manager = new AgentLockStateManager(root);
const [method, ...args] = JSON.parse(operation);
process.send({ result: manager[method](...args) });
