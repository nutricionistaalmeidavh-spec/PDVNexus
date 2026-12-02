import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const source = (path) => fs.readFileSync(new URL("../" + path, import.meta.url), "utf8");
const editions = ["windows-10", "windows-7"];

test("P0: background decorators reconcile on actual commits, not sub-second polling", () => {
  for (const edition of editions) {
    const base = "../" + edition + "/apps/pdv-demo/src/";
    const batch = edition === "windows-10" ? source("apps/pdv-demo/src/ProductBatchFefoSync.tsx") :
      fs.readFileSync(new URL("../../windows-7/apps/pdv-demo/src/ProductBatchFefoSync.tsx", import.meta.url), "utf8");
    const sale = edition === "windows-10" ? source("apps/pdv-demo/src/SaleObservationDecor.tsx") :
      fs.readFileSync(new URL("../../windows-7/apps/pdv-demo/src/SaleObservationDecor.tsx", import.meta.url), "utf8");
    const ops = edition === "windows-10" ? source("apps/pdv-demo/src/PdvOpsDecor.tsx") :
      fs.readFileSync(new URL("../../windows-7/apps/pdv-demo/src/PdvOpsDecor.tsx", import.meta.url), "utf8");
    for (const [name, body] of [["FEFO", batch], ["sale observations", sale], ["operations", ops]]) {
      assert.doesNotMatch(body, /(?:window\.)?setInterval\s*\(/, edition + " " + name + " must not poll the full snapshot");
      assert.match(body, /nexus-pdv:canonical-commit/, edition + " " + name + " must subscribe to canonical commits");
      assert.match(body, /nexus-pdv:canonical-external-write/, edition + " " + name + " must process external commits");
    }
    const app = edition === "windows-10" ? source("apps/pdv-demo/src/PdvDemoApp.tsx") :
      fs.readFileSync(new URL("../../windows-7/apps/pdv-demo/src/PdvDemoApp.tsx", import.meta.url), "utf8");
    assert.match(app, /dispatchEvent\(new CustomEvent\("nexus-pdv:canonical-commit"/, edition + " must announce persisted writes");
  }
});

test("P0: SQLite diagnostics avoid synchronously appending logs on the Electron main thread", () => {
  const main = source("apps/nexus-desktop/main.cjs");
  assert.doesNotMatch(main, /fs\.appendFileSync\(logPath/, "critical path must not synchronously append diagnostics");
  assert.match(main, /fs\.promises\.appendFile/, "diagnostics stay available asynchronously");
});

test("P1: synthetic SQLite regressions keep full revision, backup and history checks", () => {
  const sqlite = source("tests/pdv-sqlite-integration.test.mjs");
  assert.match(sqlite, /PRAGMA quick_check/);
  assert.match(sqlite, /REVISION_CONFLICT/);
  assert.match(sqlite, /50000/);
  assert.match(sqlite, /process\.cpuUsage\(/);
  assert.match(sqlite, /process\.memoryUsage\(/);
  assert.match(sqlite, /readPdvStateFromTables/);
});

test("checkout commits coalesce auxiliary jobs, serialize full reads and yield between jobs", async () => {
  const ts = await import("typescript");
  for (const edition of editions) {
    const raw = fs.readFileSync(new URL("../../" + edition + "/apps/pdv-demo/src/pdvBackgroundQueue.ts", import.meta.url), "utf8");
    const js = ts.transpileModule(raw, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText;
    const { createPdvBackgroundQueue } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
    const timers = [];
    const queue = createPdvBackgroundQueue(run => timers.push(run));
    const calls = [];
    let release;
    const first = async () => { calls.push("first"); await new Promise(resolve => { release = resolve; }); };
    const second = () => { calls.push("second"); };
    const cancelled = () => { calls.push("cancelled"); };
    const flush = () => new Promise(resolve => setImmediate(resolve));
    queue.enqueue(first); queue.enqueue(first); queue.enqueue(second); queue.enqueue(cancelled);
    queue.cancel(cancelled);
    assert.deepEqual(calls, []);
    assert.equal(timers.length, 1);
    timers.shift()(); await flush();
    assert.deepEqual(calls, ["first"]);
    queue.enqueue(second); queue.enqueue(second);
    assert.equal(timers.length, 0);
    release(); await flush();
    assert.equal(timers.length, 1);
    timers.shift()(); await flush();
    assert.deepEqual(calls, ["first", "second"]);
    assert.equal(timers.length, 0);
    const broken = () => { throw new Error("auxiliary error"); };
    queue.enqueue(broken); queue.enqueue(second);
    timers.shift()(); await flush();
    timers.shift()(); await flush();
    assert.deepEqual(calls, ["first", "second", "second"]);
  }
});

test("FEFO saves using the same revision as its input snapshot", () => {
  for (const edition of editions) {
    const raw = fs.readFileSync(new URL("../../" + edition + "/apps/pdv-demo/src/productLabelBatchStore.ts", import.meta.url), "utf8");
    const reconcile = raw.slice(raw.indexOf("export async function reconcileProductBatchFefoFromCurrentSnapshot"), raw.indexOf("export async function commitBatchStockEntry"));
    assert.match(reconcile, /desktop\.load\(PDV_STORE_KEY\)/);
    assert.match(reconcile, /await saveMainPdvSnapshot\([\s\S]*?row\.revision\)/);
    assert.match(reconcile, /REVISION_CONFLICT/);
  }
});

test("failed automatic manifest requests stay non-modal and never quit the PDV", async () => {
  const { createRequire } = await import("node:module");
  const { EventEmitter } = await import("node:events");
  const os = await import("node:os");
  const path = await import("node:path");
  const require = createRequire(import.meta.url);
  const https = require("node:https");
  const original = https.get;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pdv-update-offline-"));
  try {
    https.get = () => {
      const request = new EventEmitter();
      request.setTimeout = () => request;
      queueMicrotask(() => request.emit("error", new Error("offline")));
      return request;
    };
    for (const edition of editions) {
      const { startPdvAutoUpdater } = require("../../" + edition + "/apps/nexus-desktop/pdv-lifecycle.cjs");
      let dialogs = 0;
      let quits = 0;
      const result = await startPdvAutoUpdater({
        app: { isPackaged: true, getPath: () => temp, getVersion: () => "2.0.7", quit: () => { quits++; } },
        dialog: { showMessageBox: async () => { dialogs++; return { response: 1 }; } },
        channel: "windows10-x64",
        manifestUrl: "https://example.invalid/latest.json"
      });
      assert.equal(result.status, "error");
      assert.equal(dialogs, 0);
      assert.equal(quits, 0);
    }
  } finally {
    https.get = original;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
