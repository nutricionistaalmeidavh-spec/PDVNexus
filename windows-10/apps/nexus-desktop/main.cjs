const { app, BrowserWindow, ipcMain, safeStorage, session } = require("electron");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { SerialPort } = require("serialport");
let DatabaseSync = null;

try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  DatabaseSync = null;
}

const WINDOW_WIDTH = 1440;
const WINDOW_HEIGHT = 960;
const SECRETS_FILE = "nexus-secrets.json";
const SECRET_ENCODING = "base64";
const SERIAL_READ_EVENT = "nexus-serial:data";
const SERIAL_ERROR_EVENT = "nexus-serial:error";
const PDV_DB_FILE = "pdv-nexus.sqlite";
const APP_DB_FILE = "software-local.sqlite";
const PDV_SYNC_DEFAULT_PORT = 4174;
const TEF_BRIDGE_DEFAULT_PORT = 9090;
const PDV_BACKUP_DIR = "pdv-backups";
const PDV_SQLITE_LOG_FILE = "pdv-sqlite.log";
const PDV_SQLITE_BUSY_TIMEOUT_MS = 5000;
const APP_BACKUP_DIR = "app-backups";
const openSerialPorts = new Map();
let mainWindowRef = null;
let pdvDbRef = null;
let appDbRef = null;
let pdvSyncServerRef = null;
let pdvSyncServerMeta = null;
let tefBridgeServerRef = null;

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

function startTefBridgeServer() {
  if (tefBridgeServerRef) return;
  const port = Number(process.env.NEXUS_TEF_BRIDGE_PORT || TEF_BRIDGE_DEFAULT_PORT);
  const server = http.createServer(async (request, response) => {
    const payload = { ok: true, status: "bridge-online", provider: "Nexus Desktop Bridge", endpoint: "/pay", timestamp: new Date().toISOString() };
    if (request.url?.split("?")[0] === "/health" || request.url?.split("?")[0] === "/pay") {
      if (request.method === "POST") {
        let body = "";
        for await (const chunk of request) body += chunk;
        try { Object.assign(payload, { status: "approved", transaction: JSON.parse(body || "{}") }); } catch { /* keep a valid demo response */ }
      }
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
      response.end(JSON.stringify(payload));
      return;
    }
    response.writeHead(404); response.end();
  });
  server.on("error", (error) => { if (error.code !== "EADDRINUSE") console.error("TEF bridge error", error); });
  server.listen(port, "127.0.0.1");
  tefBridgeServerRef = server;
}

const APP_META = {
  "meu-engenheiro": {
    title: "Sr. Engenheiro"
  },
  "pdv-demo": {
    title: "PDV Nexus"
  },
  "oficina-demo": {
    title: "Sistema Oficina"
  },
  "aluguel-veiculo-demo": {
    title: "Sistema Locadora"
  }
};

function getSecretsPath() {
  return path.join(app.getPath("userData"), SECRETS_FILE);
}

function getPdvDbPath() {
  return path.join(app.getPath("userData"), PDV_DB_FILE);
}

function getAppDbPath() {
  return path.join(app.getPath("userData"), APP_DB_FILE);
}

function getPdvBackupDir() {
  return path.join(app.getPath("userData"), PDV_BACKUP_DIR);
}

function getPdvSqliteLogPath() {
  return path.join(app.getPath("userData"), PDV_SQLITE_LOG_FILE);
}

// Serialize diagnostic writes outside the synchronous Electron/SQLite critical path.
let pdvSqliteLogQueue = Promise.resolve();
function appendPdvSqliteLog(phase, detail = "") {
  const logPath = getPdvSqliteLogPath();
  const safeDetail = String(detail || "").replace(/[\r\n]+/g, " ").slice(0, 800);
  const line = `[${new Date().toISOString()}] ${phase}${safeDetail ? ` | ${safeDetail}` : ""}\n`;
  pdvSqliteLogQueue = pdvSqliteLogQueue.then(async () => {
    await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
    await fs.promises.appendFile(logPath, line, "utf8");
  }).catch(() => {
    // Diagnostics must never prevent the PDV from opening or saving a sale.
  });
}

function describePdvOperationResources(startCpu, startHeap) {
  const cpu = process.cpuUsage(startCpu);
  const heapUsed = process.memoryUsage().heapUsed;
  return `cpuUserMs=${(cpu.user / 1000).toFixed(2)}; cpuSystemMs=${(cpu.system / 1000).toFixed(2)}; heapDeltaMb=${((heapUsed - startHeap) / (1024 * 1024)).toFixed(2)}; heapUsedMb=${(heapUsed / (1024 * 1024)).toFixed(2)}`;
}

function normalizePdvSqliteError(error, operation) {
  const message = error instanceof Error ? error.message : String(error);
  if (/database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)) {
    return new Error(`O banco local ficou temporariamente ocupado durante ${operation}. Feche outras instâncias do PDV e tente novamente.`);
  }
  return error instanceof Error ? error : new Error(message);
}

function getAppBackupDir(scope) {
  const safeScope = String(scope ?? "app").replace(/[^a-z0-9-]/gi, "-").replace(/^-+|-+$/g, "") || "app";
  return path.join(app.getPath("userData"), APP_BACKUP_DIR, safeScope);
}

function listAppBackupFiles(scope) {
  const backupDir = getAppBackupDir(scope);
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const filePath = path.join(backupDir, name);
      const stat = fs.statSync(filePath);
      return { name, path: filePath, createdAt: stat.mtime.toISOString(), size: stat.size };
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function writeAppBackup(options) {
  const scope = options?.scope;
  const backupDir = getAppBackupDir(scope);
  fs.mkdirSync(backupDir, { recursive: true });
  const createdAt = new Date().toISOString();
  const timestamp = createdAt.replace(/\W+/g, "-").replace(/-$/, "");
  const reason = String(options?.reason ?? "auto").replace(/[^a-z0-9-]/gi, "-") || "auto";
  const filePath = path.join(backupDir, `${timestamp}-${reason}.json`);
  fs.writeFileSync(filePath, String(options?.snapshotJson ?? "{}"), "utf8");
  const retention = Math.max(Number(options?.retention ?? 14) || 14, 1);
  for (const file of listAppBackupFiles(scope).slice(retention)) fs.unlinkSync(file.path);
  return { path: filePath, createdAt, files: listAppBackupFiles(scope) };
}

function getPdvDatabase() {
  if (!DatabaseSync) {
    throw new Error("SQLite nativo indisponivel nesta versao do Electron.");
  }

  if (pdvDbRef) {
    return pdvDbRef;
  }

  const dbPath = getPdvDbPath();
  appendPdvSqliteLog("database.open.start", dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = ${PDV_SQLITE_BUSY_TIMEOUT_MS}`);
    appendPdvSqliteLog("database.open.ready", `busy_timeout=${PDV_SQLITE_BUSY_TIMEOUT_MS}ms`);
    appendPdvSqliteLog("schema.ensure.start");
  } catch (error) {
    appendPdvSqliteLog("database.open.error", error?.message || error);
    throw normalizePdvSqliteError(error, "a abertura do banco");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS pdv_store (
      store_key TEXT PRIMARY KEY,
      snapshot_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS pdv_meta (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pdv_migration_backups (
      store_key TEXT PRIMARY KEY,
      snapshot_json TEXT NOT NULL,
      backed_up_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pdv_products (
      store_key TEXT NOT NULL,
      product_code TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (store_key, product_code)
    );
    CREATE TABLE IF NOT EXISTS pdv_customers (
      store_key TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (store_key, customer_id)
    );
    CREATE TABLE IF NOT EXISTS pdv_sales (
      store_key TEXT NOT NULL,
      sale_number TEXT NOT NULL,
      finalized_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (store_key, sale_number)
    );
    CREATE TABLE IF NOT EXISTS pdv_sale_items (
      store_key TEXT NOT NULL,
      sale_number TEXT NOT NULL,
      item_index INTEGER NOT NULL,
      product_code TEXT NOT NULL,
      product_name TEXT NOT NULL,
      quantity REAL NOT NULL,
      total_price REAL NOT NULL,
      PRIMARY KEY (store_key, sale_number, item_index)
    );
    CREATE TABLE IF NOT EXISTS pdv_cancelled_sales (
      store_key TEXT NOT NULL,
      sale_number TEXT NOT NULL,
      finalized_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (store_key, sale_number)
    );
    CREATE TABLE IF NOT EXISTS pdv_inventory_movements (
      store_key TEXT NOT NULL,
      movement_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (store_key, movement_id)
    );
    CREATE TABLE IF NOT EXISTS pdv_settings (
      store_key TEXT NOT NULL,
      setting_name TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (store_key, setting_name)
    );
    CREATE INDEX IF NOT EXISTS idx_pdv_sales_finalized_at ON pdv_sales (store_key, finalized_at);
    CREATE INDEX IF NOT EXISTS idx_pdv_sale_items_product ON pdv_sale_items (store_key, product_code);
  `);
  // Additive migration: keep all existing rows when upgrading a legacy installation.
  if (!db.prepare("PRAGMA table_info(pdv_store)").all().some((row) => row.name === "revision")) {
    db.exec("ALTER TABLE pdv_store ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
  }
  appendPdvSqliteLog("schema.ensure.done");
  try {
    const integrityRow = db.prepare("PRAGMA quick_check").get();
    const integrityValue = integrityRow ? String(Object.values(integrityRow)[0] ?? "") : "";
    appendPdvSqliteLog("integrity.quick_check", integrityValue || "sem retorno");
    if (integrityValue && integrityValue.toLowerCase() !== "ok") {
      throw new Error(`Falha de integridade do SQLite: ${integrityValue}`);
    }
    resetPdvDataForNewInstalledVersion(db);
    pdvDbRef = db;
    appendPdvSqliteLog("database.ready");
    return db;
  } catch (error) {
    appendPdvSqliteLog("database.prepare.error", error?.message || error);
    try { db.close(); } catch {}
    throw normalizePdvSqliteError(error, "a preparação do banco");
  }
}

function resetPdvDataForNewInstalledVersion(db) {
  // An application update must NEVER delete customers, products, inventory or sales.
  // Track the installed version as migration metadata. Schema migrations are additive.
  const version = app.getVersion();
  const previousVersion = db.prepare("SELECT value FROM pdv_meta WHERE name = ?").get("installed-pdv-version")?.value;
  if (previousVersion === version) return;
  db.prepare("INSERT INTO pdv_meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
    .run("installed-pdv-version", version);
}

function getAppDatabase() {
  if (!DatabaseSync) {
    throw new Error("SQLite nativo indisponivel nesta versao do Electron.");
  }

  if (appDbRef) {
    return appDbRef;
  }

  const dbPath = getAppDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_store (
      store_key TEXT PRIMARY KEY,
      snapshot_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  appDbRef = db;
  return db;
}

function loadAppStoreSnapshot(storeKey) {
  const db = getAppDatabase();
  const row = db.prepare("SELECT snapshot_json AS snapshotJson, updated_at AS updatedAt FROM app_store WHERE store_key = ?").get(String(storeKey ?? "default"));
  return row ?? null;
}

function saveAppStoreSnapshot(storeKey, snapshotJson) {
  const db = getAppDatabase();
  const updatedAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO app_store (store_key, snapshot_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(store_key) DO UPDATE SET
      snapshot_json = excluded.snapshot_json,
      updated_at = excluded.updated_at
  `).run(String(storeKey ?? "default"), String(snapshotJson ?? "{}"), updatedAt);
  return { updatedAt };
}

// --- Saneamento de backups aninhados (hotfix 2.0.9) ---
// Até a 2.0.7, cada backup automático gravava o snapshot inteiro INCLUINDO os
// backups anteriores (string JSON escapada dentro de string JSON). O tamanho
// cresce exponencialmente a cada venda e, ao passar de algumas centenas de MB,
// o renderer morre por memória ao carregar/salvar: tela preta "do nada".
// A 2.0.8 parou de criar novos aninhados, mas os já gravados continuam no banco.
// Aqui removemos o aninhamento na leitura e na gravação, no processo principal,
// antes de qualquer dado chegar ao renderer.
const PDV_MAX_BACKUP_SNAPSHOT_CHARS = 16 * 1024 * 1024;
const PDV_MAX_EMBEDDED_BACKUPS = 30;

function stripNestedPdvBackup(snapshotJson) {
  if (typeof snapshotJson !== "string" || !snapshotJson.trim()) return null;
  if (snapshotJson.length > PDV_MAX_BACKUP_SNAPSHOT_CHARS) return null;
  if (!snapshotJson.includes("\"autoBackups\"")) return snapshotJson;
  try {
    const inner = JSON.parse(snapshotJson);
    if (!inner || typeof inner !== "object") return null;
    const ext = inner.extensions;
    if (!ext || typeof ext !== "object" || !Array.isArray(ext.autoBackups) || ext.autoBackups.length === 0) return snapshotJson;
    return JSON.stringify({ ...inner, extensions: { ...ext, autoBackups: [] } });
  } catch {
    return null;
  }
}

function sanitizePdvAutoBackups(extensions) {
  if (!extensions || typeof extensions !== "object" || !Array.isArray(extensions.autoBackups)) {
    return { extensions, changed: false, dropped: 0 };
  }
  let changed = false;
  let dropped = 0;
  const cleaned = [];
  for (const backup of extensions.autoBackups) {
    if (cleaned.length >= PDV_MAX_EMBEDDED_BACKUPS) { dropped++; changed = true; continue; }
    const snapshotJson = stripNestedPdvBackup(backup?.snapshotJson);
    if (snapshotJson === null) { dropped++; changed = true; continue; }
    if (snapshotJson !== backup.snapshotJson) changed = true;
    cleaned.push({ ...backup, snapshotJson });
  }
  return { extensions: changed ? { ...extensions, autoBackups: cleaned } : extensions, changed, dropped };
}

function sanitizePdvStateBackups(state) {
  if (!state || typeof state !== "object" || !state.extensions || typeof state.extensions !== "object") {
    return { state, changed: false, dropped: 0 };
  }
  const result = sanitizePdvAutoBackups(state.extensions);
  return { state: result.changed ? { ...state, extensions: result.extensions } : state, changed: result.changed, dropped: result.dropped };
}
// --- fim do saneamento ---

const PDV_OVERSIZED_ROW_CHARS = 48 * 1024 * 1024;

function shrinkOversizedPdvBackupRows(db, key) {
  const ext = db.prepare("SELECT length(payload_json) AS size FROM pdv_settings WHERE store_key = ? AND setting_name = 'extensions'").get(key);
  const mirror = db.prepare("SELECT length(snapshot_json) AS size FROM pdv_store WHERE store_key = ?").get(key);
  const extSize = Number(ext?.size ?? 0);
  const mirrorSize = Number(mirror?.size ?? 0);
  if (extSize <= PDV_OVERSIZED_ROW_CHARS && mirrorSize <= PDV_OVERSIZED_ROW_CHARS) return false;
  // Feito no próprio SQLite: a linha pode ser grande demais para virar string no V8.
  // Só a lista de backups embutidos é zerada; vendas, produtos e estoque vivem em tabelas próprias
  // e os backups em arquivo (pasta de backups) continuam intactos.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE pdv_settings SET payload_json = json_set(payload_json, '$.autoBackups', json('[]')) WHERE store_key = ? AND setting_name = 'extensions' AND json_valid(payload_json)").run(key);
    db.prepare("UPDATE pdv_store SET snapshot_json = json_set(snapshot_json, '$.extensions.autoBackups', json('[]')) WHERE store_key = ? AND json_valid(snapshot_json)").run(key);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  appendPdvSqliteLog("load.backups.shrunk", `store=${key}; extensionsChars=${extSize}; mirrorChars=${mirrorSize}`);
  return true;
}

function loadPdvStoreSnapshot(storeKey) {
  const startedAt = Date.now();
  const startCpu = process.cpuUsage();
  const startHeap = process.memoryUsage().heapUsed;
  const key = String(storeKey ?? "default");
  appendPdvSqliteLog("load.start", `store=${key}`);
  try {
    const db = getPdvDatabase();
    appendPdvSqliteLog("load.migration.start", `store=${key}`);
    migrateLegacyPdvSnapshotIfNeeded(db, key);
    appendPdvSqliteLog("load.migration.done", `store=${key}`);
    shrinkOversizedPdvBackupRows(db, key);
    appendPdvSqliteLog("load.read.start", `store=${key}`);
    const rawState = readPdvStateFromTables(db, key);
    const sanitized = sanitizePdvStateBackups(rawState);
    const state = sanitized.state;
    if (sanitized.changed) appendPdvSqliteLog("load.backups.sanitized", `store=${key}; dropped=${sanitized.dropped}`);
    appendPdvSqliteLog("load.read.done", `store=${key}; found=${Boolean(state)}`);
    if (!state) {
      appendPdvSqliteLog("load.done", `store=${key}; empty=true; ms=${Date.now() - startedAt}; ${describePdvOperationResources(startCpu, startHeap)}`);
      return null;
    }
    const persisted = db.prepare("SELECT updated_at AS updatedAt, revision FROM pdv_store WHERE store_key = ?").get(key);
    const result = { snapshotJson: JSON.stringify(state), updatedAt: persisted?.updatedAt ?? getPdvUpdatedAt(db, key), revision: Number(persisted?.revision ?? 0) };
    appendPdvSqliteLog("load.done", `store=${key}; ms=${Date.now() - startedAt}; ${describePdvOperationResources(startCpu, startHeap)}`);
    return result;
  } catch (error) {
    appendPdvSqliteLog("load.error", `store=${key}; ms=${Date.now() - startedAt}; ${error?.message || error}`);
    throw normalizePdvSqliteError(error, "a leitura dos dados");
  }
}

function savePdvStoreSnapshot(storeKey, snapshotJson, expectedRevision) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new Error("REVISION_REQUIRED: leitura canônica obrigatória antes de gravar.");
  }
  const startedAt = Date.now();
  const startCpu = process.cpuUsage();
  const startHeap = process.memoryUsage().heapUsed;
  const key = String(storeKey ?? "default");
  appendPdvSqliteLog("save.start", `store=${key}`);
  const db = getPdvDatabase();
  const updatedAt = new Date().toISOString();
  let state;
  try {
    state = JSON.parse(String(snapshotJson ?? "{}"));
    // A partial, corrupt or stale client payload must never erase canonical tables.
    if (!state || typeof state !== "object" || !Array.isArray(state.catalogProducts) ||
        !Array.isArray(state.registeredCustomers) || !Array.isArray(state.completedSales) ||
        !state.extensions || typeof state.extensions !== "object" || Array.isArray(state.extensions)) {
      throw new Error("Snapshot incompleto: produtos, clientes, vendas e extensões são obrigatórios.");
    }
  } catch {
    throw new Error("Snapshot do PDV inválido; os dados não foram gravados.");
  }
  state = sanitizePdvStateBackups(state).state;
  try {
    writePdvStateToTables(db, key, state, updatedAt, expectedRevision);
    appendPdvSqliteLog("save.done", `store=${key}; ms=${Date.now() - startedAt}; ${describePdvOperationResources(startCpu, startHeap)}`);
    const row = db.prepare("SELECT revision FROM pdv_store WHERE store_key = ?").get(key);
    return { updatedAt, revision: Number(row?.revision ?? 0) };
  } catch (error) {
    appendPdvSqliteLog("save.error", `store=${key}; ms=${Date.now() - startedAt}; ${error?.message || error}`);
    throw normalizePdvSqliteError(error, "a gravação dos dados");
  }
}

function parsePdvJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function getPdvUpdatedAt(db, storeKey) {
  return db.prepare("SELECT updated_at AS updatedAt FROM pdv_store WHERE store_key = ?").get(storeKey)?.updatedAt ?? new Date().toISOString();
}

function migrateLegacyPdvSnapshotIfNeeded(db, storeKey) {
  const migrated = db.prepare("SELECT value FROM pdv_meta WHERE name = ?").get(`direct-schema:${storeKey}`);
  if (migrated) return;
  const legacy = db.prepare("SELECT snapshot_json AS snapshotJson, updated_at AS updatedAt FROM pdv_store WHERE store_key = ?").get(storeKey);
  if (legacy?.snapshotJson) {
    db.prepare("INSERT OR IGNORE INTO pdv_migration_backups (store_key, snapshot_json, backed_up_at) VALUES (?, ?, ?)").run(storeKey, legacy.snapshotJson, new Date().toISOString());
    writePdvStateToTables(db, storeKey, parsePdvJson(legacy.snapshotJson, {}), legacy.updatedAt || new Date().toISOString());
  }
  db.prepare("INSERT OR REPLACE INTO pdv_meta (name, value) VALUES (?, ?)").run(`direct-schema:${storeKey}`, "1");
}

function writePdvStateToTables(db, storeKey, state, updatedAt, expectedRevision) {
  const products = Array.isArray(state.catalogProducts) ? state.catalogProducts : [];
  const customers = Array.isArray(state.registeredCustomers) ? state.registeredCustomers : [];
  const sales = Array.isArray(state.completedSales) ? state.completedSales : [];
  const extensions = state.extensions && typeof state.extensions === "object" ? state.extensions : {};
  const cancelledSales = Array.isArray(extensions.cancelledSales) ? extensions.cancelledSales : [];
  const inventoryMovements = Array.isArray(extensions.inventoryMovements) ? extensions.inventoryMovements : [];
  db.exec("BEGIN IMMEDIATE");
  try {
    if (expectedRevision !== undefined) {
      const current = db.prepare("SELECT revision FROM pdv_store WHERE store_key = ?").get(storeKey);
      const revision = Number(current?.revision ?? 0);
      if (revision !== expectedRevision) {
        const conflict = new Error("REVISION_CONFLICT: o caixa foi atualizado por outro terminal. Recarregue os dados antes de repetir a operação.");
        conflict.code = "REVISION_CONFLICT";
        throw conflict;
      }
    }
    // Delta writes: preserve stable rowids and avoid rewriting historical sales on every cash change.
    // All changes remain in the same SQLite transaction and under the revision/CAS gate.
    const syncRows = (table, idColumn, records, idOf, extraColumns = [], extraOf = () => [], onChange = () => {}, onRemove = () => {}) => {
      const existing = new Map(db.prepare(`SELECT ${idColumn} AS entityId, payload_json AS payloadJson FROM ${table} WHERE store_key = ?`)
        .all(storeKey).map((row) => [String(row.entityId), String(row.payloadJson)]));
      const columns = ["store_key", idColumn, ...extraColumns, "payload_json"];
      const changedColumns = [...extraColumns, "payload_json"];
      const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
        ON CONFLICT(store_key, ${idColumn}) DO UPDATE SET ${changedColumns.map((column) => `${column} = excluded.${column}`).join(", ")}`;
      const upsert = db.prepare(sql);
      const remove = db.prepare(`DELETE FROM ${table} WHERE store_key = ? AND ${idColumn} = ?`);
      const seen = new Set();
      for (const record of records) {
        const rawId = idOf(record);
        if (rawId === undefined || rawId === null || rawId === "") continue;
        const id = String(rawId);
        if (seen.has(id)) throw new Error(`Identificador duplicado em ${table}: ${id}`);
        seen.add(id);
        const payload = JSON.stringify(record);
        if (existing.get(id) !== payload) {
          upsert.run(storeKey, id, ...extraOf(record), payload);
          onChange(record, id);
        }
        existing.delete(id);
      }
      for (const id of existing.keys()) {
        remove.run(storeKey, id);
        onRemove(id);
      }
    };
    syncRows("pdv_products", "product_code", products, (product) => product?.productCode);
    syncRows("pdv_customers", "customer_id", customers, (customer) => customer?.id);
    const removeSaleItems = db.prepare("DELETE FROM pdv_sale_items WHERE store_key = ? AND sale_number = ?");
    const insertSaleItem = db.prepare("INSERT INTO pdv_sale_items (store_key, sale_number, item_index, product_code, product_name, quantity, total_price) VALUES (?, ?, ?, ?, ?, ?, ?)");
    syncRows("pdv_sales", "sale_number", sales, (sale) => sale?.number,
      ["finalized_at"], (sale) => [String(sale.finalizedAt ?? "")],
      (sale, id) => {
        removeSaleItems.run(storeKey, id);
        for (const [index, item] of (Array.isArray(sale.items) ? sale.items : []).entries()) {
          insertSaleItem.run(storeKey, id, index, String(item.productCode ?? ""), String(item.productName ?? ""), Number(item.quantity) || 0, Number(item.totalPrice) || 0);
        }
      },
      (id) => removeSaleItems.run(storeKey, id)
    );
    syncRows("pdv_cancelled_sales", "sale_number", cancelledSales, (sale) => sale?.number,
      ["finalized_at"], (sale) => [String(sale.finalizedAt ?? "")]);
    syncRows("pdv_inventory_movements", "movement_id", inventoryMovements, (movement) => movement?.id,
      ["created_at"], (movement) => [String(movement.createdAt ?? "")]);
    const settings = [
      ["cashSession", JSON.stringify(state.cashSession ?? null)],
      ["paymentOptions", JSON.stringify(state.paymentOptions ?? [])],
      ["deviceConfig", JSON.stringify(state.deviceConfig ?? {})],
      ["extensions", JSON.stringify({ ...extensions, cancelledSales: [], inventoryMovements: [] })]
    ];
    const previousSettings = new Map(db.prepare("SELECT setting_name AS name, payload_json AS payloadJson FROM pdv_settings WHERE store_key = ?")
      .all(storeKey).map((row) => [String(row.name), String(row.payloadJson)]));
    const upsertSetting = db.prepare(`INSERT INTO pdv_settings (store_key, setting_name, payload_json) VALUES (?, ?, ?)
      ON CONFLICT(store_key, setting_name) DO UPDATE SET payload_json = excluded.payload_json`);
    for (const [name, payload] of settings) {
      if (previousSettings.get(name) !== payload) upsertSetting.run(storeKey, name, payload);
      previousSettings.delete(name);
    }
    const removeSetting = db.prepare("DELETE FROM pdv_settings WHERE store_key = ? AND setting_name = ?");
    for (const name of previousSettings.keys()) removeSetting.run(storeKey, name);
    db.prepare("INSERT OR REPLACE INTO pdv_meta (name, value) VALUES (?, ?)").run(`direct-schema:${storeKey}`, "1");
    // The snapshot compatibility view and normalized tables commit atomically.
    db.prepare("INSERT INTO pdv_store (store_key, snapshot_json, updated_at, revision) VALUES (?, ?, ?, 1) ON CONFLICT(store_key) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at, revision = pdv_store.revision + 1")
      .run(storeKey, JSON.stringify(state), updatedAt);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function readPdvStateFromTables(db, storeKey) {
  const hasData = db.prepare("SELECT 1 AS found FROM pdv_products WHERE store_key = ? LIMIT 1").get(storeKey)
    || db.prepare("SELECT 1 AS found FROM pdv_settings WHERE store_key = ? LIMIT 1").get(storeKey);
  if (!hasData) return null;
  const readRows = (table, orderBy) => db.prepare(`SELECT payload_json AS payloadJson FROM ${table} WHERE store_key = ? ORDER BY ${orderBy}`).all(storeKey).map((row) => parsePdvJson(row.payloadJson, null)).filter(Boolean);
  const settings = new Map(db.prepare("SELECT setting_name AS name, payload_json AS payloadJson FROM pdv_settings WHERE store_key = ?").all(storeKey).map((row) => [row.name, parsePdvJson(row.payloadJson, null)]));
  const extensions = settings.get("extensions") && typeof settings.get("extensions") === "object" ? settings.get("extensions") : {};
  const mirrorRow = db.prepare("SELECT snapshot_json AS snapshotJson FROM pdv_store WHERE store_key = ?").get(storeKey);
  const mirror = parsePdvJson(mirrorRow?.snapshotJson, {});
  const restoreOrder = (rows, desired, idOf) => {
    if (!Array.isArray(desired)) return rows;
    const positions = new Map(desired.map((record, index) => [String(idOf(record)), index]));
    return rows.sort((a, b) => (positions.get(String(idOf(a))) ?? Number.MAX_SAFE_INTEGER) -
      (positions.get(String(idOf(b))) ?? Number.MAX_SAFE_INTEGER));
  };
  return {
    catalogProducts: readRows("pdv_products", "product_code"),
    registeredCustomers: readRows("pdv_customers", "customer_id"),
    completedSales: restoreOrder(readRows("pdv_sales", "rowid"), mirror?.completedSales, (sale) => sale?.number),
    cashSession: settings.get("cashSession") ?? null,
    paymentOptions: settings.get("paymentOptions") ?? [],
    deviceConfig: settings.get("deviceConfig") ?? {},
    extensions: {
      ...extensions,
      cancelledSales: restoreOrder(readRows("pdv_cancelled_sales", "rowid"), mirror?.extensions?.cancelledSales, (sale) => sale?.number),
      inventoryMovements: restoreOrder(readRows("pdv_inventory_movements", "rowid"), mirror?.extensions?.inventoryMovements, (movement) => movement?.id)
    }
  };
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, content-type, x-nexus-token",
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
    "Content-Type": "application/json; charset=utf-8"
  });
  response.end(JSON.stringify(payload));
}

function isPdvSyncAuthorized(request, token) {
  if (!token) return false;
  return request.headers["x-nexus-token"] === token || request.headers.authorization === `Bearer ${token}`;
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("error", reject);
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function handlePdvSyncRequest(request, response, options) {
  if (request.method === "OPTIONS") {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (!isPdvSyncAuthorized(request, options.token)) {
    sendJson(response, 401, { error: "Token de sincronizacao invalido." });
    return;
  }

  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const storeKey = options.storeKey || "default";
  if (url.searchParams.has("storeKey") && url.searchParams.get("storeKey") !== storeKey) {
    sendJson(response, 403, { error: "Outra loja não pode ser acessada com este token." });
    return;
  }

  if (request.method === "GET" && url.pathname === "/health") {
    sendJson(response, 200, { ok: true, storeKey, updatedAt: new Date().toISOString() });
    return;
  }

  if (request.method === "GET" && url.pathname === "/pdv-store") {
    sendJson(response, 200, loadPdvStoreSnapshot(storeKey));
    return;
  }

  if (request.method === "PUT" && url.pathname === "/pdv-store") {
    const body = await readRequestBody(request);
    const parsed = JSON.parse(body || "{}");
    // HTTP clients MUST use compare-and-swap; blindly replacing the shared state loses sales.
    if (!Number.isSafeInteger(parsed.expectedRevision) || parsed.expectedRevision < 0) {
      sendJson(response, 428, { error: "expectedRevision obrigatório; primeiro consulte GET /pdv-store." });
      return;
    }
    const snapshotJson = typeof parsed.snapshotJson === "string" ? parsed.snapshotJson : JSON.stringify(parsed.snapshot ?? {});
    try {
      sendJson(response, 200, savePdvStoreSnapshot(storeKey, snapshotJson, parsed.expectedRevision));
    } catch (error) {
      if (error?.code === "REVISION_CONFLICT") {
        sendJson(response, 409, { error: error.message, current: loadPdvStoreSnapshot(storeKey)?.revision });
        return;
      }
      throw error;
    }
    return;
  }

  sendJson(response, 404, { error: "Rota de sincronizacao nao encontrada." });
}

function stopPdvSyncServer() {
  return new Promise((resolve) => {
    if (!pdvSyncServerRef) {
      pdvSyncServerMeta = null;
      resolve({ running: false });
      return;
    }
    const server = pdvSyncServerRef;
    pdvSyncServerRef = null;
    pdvSyncServerMeta = null;
    server.close(() => resolve({ running: false }));
  });
}

function listPdvBackupFiles() {
  const backupDir = getPdvBackupDir();
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const filePath = path.join(backupDir, name);
      const stat = fs.statSync(filePath);
      return { name, path: filePath, createdAt: stat.mtime.toISOString(), size: stat.size };
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function writePdvBackup(snapshotJson, reason, retention) {
  const backupDir = getPdvBackupDir();
  fs.mkdirSync(backupDir, { recursive: true });
  const createdAt = new Date().toISOString();
  const safeCreatedAt = createdAt.replace(/\W+/g, "-").replace(/-$/, "");
  const safeReason = String(reason ?? "auto").replace(/\W+/g, "-").replace(/-$/, "") || "auto";
  const filePath = path.join(backupDir, `pdv-${safeCreatedAt}-${safeReason}.json`);
  fs.writeFileSync(filePath, String(snapshotJson ?? "{}"), "utf8");
  const keep = Math.max(Number(retention ?? 7) || 7, 1);
  for (const file of listPdvBackupFiles().slice(keep)) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // best effort retention cleanup
    }
  }
  return { path: filePath, createdAt, files: listPdvBackupFiles() };
}

function readSecrets() {
  try {
    const filePath = getSecretsPath();
    if (!fs.existsSync(filePath)) {
      return {};
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

function writeSecrets(nextValue) {
  const filePath = getSecretsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(nextValue, null, 2), "utf8");
}

function encryptSecret(value) {
  if (!value) {
    return "";
  }

  if (!safeStorage.isEncryptionAvailable()) {
    return value;
  }

  return safeStorage.encryptString(value).toString(SECRET_ENCODING);
}

function decryptSecret(value) {
  if (!value) {
    return "";
  }

  if (!safeStorage.isEncryptionAvailable()) {
    return value;
  }

  try {
    return safeStorage.decryptString(Buffer.from(value, SECRET_ENCODING));
  } catch {
    return "";
  }
}

function getRendererAppName() {
  if (process.env.NEXUS_APP === "pdv-demo") return "pdv-demo";
  if (process.env.NEXUS_APP === "oficina-demo") return "oficina-demo";
  if (process.env.NEXUS_APP === "aluguel-veiculo-demo") return "aluguel-veiculo-demo";
  // The packaged PDV installer does not inherit the build-time environment.
  // Detect the renderer included in the installed app so it cannot fall back
  // to the other product when launched by the customer.
  if (app.isPackaged && fs.existsSync(path.join(__dirname, "pdv-demo", "dist", "index.html"))) return "pdv-demo";
  if (app.isPackaged && fs.existsSync(path.join(__dirname, "oficina-demo", "dist", "index.html"))) return "oficina-demo";
  if (app.isPackaged && fs.existsSync(path.join(__dirname, "aluguel-veiculo-demo", "dist", "index.html"))) return "aluguel-veiculo-demo";
  return "meu-engenheiro";
}

function getRendererMeta() {
  return APP_META[getRendererAppName()] ?? APP_META["meu-engenheiro"];
}

function resolveRendererIndexPath() {
  const appName = getRendererAppName();
  const packagedPath = path.join(__dirname, appName, "dist", "index.html");
  const devPath = path.join(__dirname, "..", appName, "dist", "index.html");
  return fs.existsSync(packagedPath) ? packagedPath : devPath;
}

function setupDevicePermissions() {
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
    return ["serial", "hid", "usb"].includes(permission);
  });

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(["serial", "hid", "usb"].includes(permission));
  });

  session.defaultSession.on("select-serial-port", (_event, portList, _webContents, callback) => {
    callback(portList[0]?.portId ?? "");
  });

  session.defaultSession.on("select-hid-device", (_event, details, callback) => {
    callback(details.deviceList[0]?.deviceId ?? "");
  });
}

function emitSerialData(portPath, data) {
  mainWindowRef?.webContents.send(SERIAL_READ_EVENT, {
    path: portPath,
    data: data.toString("utf8")
  });
}

function emitSerialError(portPath, error) {
  mainWindowRef?.webContents.send(SERIAL_ERROR_EVENT, {
    path: portPath,
    message: error instanceof Error ? error.message : String(error)
  });
}

function renderLoadFailure(mainWindow, error) {
  const message = error instanceof Error ? error.message : String(error);
  const safeMessage = message.replace(/[&<>\"']/g, (char) => {
    return {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    }[char];
  });

  const html = `<!doctype html>
  <html lang="pt-BR">
    <head>
      <meta charset="utf-8" />
      <title>Falha ao abrir app</title>
      <style>
        body { margin: 0; font-family: Segoe UI, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; }
        main { max-width: 720px; padding: 32px; }
        h1 { margin-top: 0; font-size: 32px; }
        pre { padding: 16px; background: #111827; border-radius: 12px; overflow: auto; white-space: pre-wrap; }
      </style>
    </head>
    <body>
      <main>
        <h1>Falha ao abrir o aplicativo</h1>
        <p>O Electron nao conseguiu carregar a interface renderizada.</p>
        <pre>${safeMessage}</pre>
      </main>
    </body>
  </html>`;

  mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function createMainWindow() {
  const rendererMeta = getRendererMeta();
  const mainWindow = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    minWidth: 1100,
    minHeight: 760,
    backgroundColor: "#0f172a",
    show: false,
    title: rendererMeta.title,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(__dirname, "preload.cjs")
    }
  });

  mainWindowRef = mainWindow;
  mainWindow.removeMenu();
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.loadFile(resolveRendererIndexPath()).catch((error) => renderLoadFailure(mainWindow, error));

  return mainWindow;
}

ipcMain.handle("nexus-secret:get", (_event, key) => {
  const secrets = readSecrets();
  return typeof secrets[key] === "string" ? decryptSecret(secrets[key]) : "";
});

ipcMain.handle("nexus-secret:set", (_event, key, value) => {
  const secrets = readSecrets();
  secrets[key] = encryptSecret(String(value ?? ""));
  writeSecrets(secrets);
  return true;
});

ipcMain.handle("nexus-secret:remove", (_event, key) => {
  const secrets = readSecrets();
  delete secrets[key];
  writeSecrets(secrets);
  return true;
});

ipcMain.handle("nexus-secret:encryption-available", () => safeStorage.isEncryptionAvailable());

ipcMain.handle("nexus-pdv-store:status", () => ({
  available: Boolean(DatabaseSync),
  path: getPdvDbPath(),
  machineName: os.hostname()
}));

ipcMain.handle("nexus-pdv-store:load", (_event, storeKey) => {
  return loadPdvStoreSnapshot(storeKey);
});

ipcMain.handle("nexus-pdv-store:save", (_event, storeKey, snapshotJson, expectedRevision) => {
  return savePdvStoreSnapshot(storeKey, snapshotJson, expectedRevision);
});

ipcMain.handle("app-store:status", () => ({
  available: Boolean(DatabaseSync),
  path: getAppDbPath()
}));

ipcMain.handle("app-store:load", (_event, storeKey) => {
  return loadAppStoreSnapshot(storeKey);
});

ipcMain.handle("app-store:save", (_event, storeKey, snapshotJson) => {
  return saveAppStoreSnapshot(storeKey, snapshotJson);
});

ipcMain.handle("app-backup:list", (_event, scope) => ({ directory: getAppBackupDir(scope), files: listAppBackupFiles(scope) }));
ipcMain.handle("app-backup:write", (_event, options) => writeAppBackup(options));

ipcMain.handle("nexus-pdv-sync:status", () => pdvSyncServerMeta ?? { running: false });

ipcMain.handle("nexus-pdv-sync:start", async (_event, options) => {
  if (!DatabaseSync) {
    throw new Error("SQLite nativo indisponivel; servidor multi-caixa precisa do banco desktop.");
  }

  if (pdvSyncServerRef) {
    return pdvSyncServerMeta;
  }

  const port = Number(options?.port ?? PDV_SYNC_DEFAULT_PORT) || PDV_SYNC_DEFAULT_PORT;
  const token = String(options?.token ?? "").trim();
  if (token.length < 16) throw new Error("Token de sincronização obrigatório (mínimo 16 caracteres) para proteger dados comerciais.");
  const storeKey = String(options?.storeKey ?? "default");
  const server = http.createServer((request, response) => {
    handlePdvSyncRequest(request, response, { token, storeKey }).catch((error) => {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => resolve(true));
  });

  pdvSyncServerRef = server;
  pdvSyncServerMeta = {
    running: true,
    host: "0.0.0.0",
    port,
    url: `http://127.0.0.1:${port}`,
    storeKey,
    tokenRequired: Boolean(token)
  };
  return pdvSyncServerMeta;
});

ipcMain.handle("nexus-pdv-sync:stop", () => stopPdvSyncServer());

ipcMain.handle("nexus-pdv-backup:list", () => ({
  directory: getPdvBackupDir(),
  files: listPdvBackupFiles()
}));

ipcMain.handle("nexus-pdv-backup:write", (_event, options) => writePdvBackup(options?.snapshotJson, options?.reason, options?.retention));

ipcMain.handle("nexus-print:receipt", async (_event, options) => {
  const receipt = String(options?.text ?? "");
  const width = Number(options?.width ?? 32);
  const requestedPaperFormat = String(options?.paperFormat ?? "");
  const paperFormat = ["58mm", "80mm", "a4-half"].includes(requestedPaperFormat)
    ? requestedPaperFormat
    : width >= 80 ? "a4-half" : width >= 42 ? "80mm" : "58mm";
  const isA4Half = paperFormat === "a4-half";
  const printWindow = new BrowserWindow({
    width: isA4Half ? 840 : width <= 32 ? 320 : 420,
    height: isA4Half ? 600 : 640,
    show: false,
    webPreferences: { sandbox: true }
  });
  const safeReceipt = receipt.replace(/[&<>\"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  const printHtml = isA4Half
    ? `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8" /><style>@page { size: A4 portrait; margin: 0; } html, body { margin: 0; padding: 0; background: #fff; color: #000; } .receipt-half { width: 210mm; height: 148.5mm; box-sizing: border-box; padding: 8mm 10mm; overflow: visible; } pre { margin: 0; font-family: Consolas, "Courier New", monospace; font-size: 9pt; line-height: 1.15; white-space: pre-wrap; overflow-wrap: anywhere; }</style></head><body><section class="receipt-half"><pre>${safeReceipt}</pre></section></body></html>`
    : `<pre style="font-family: Consolas, monospace; font-size: 12px; white-space: pre-wrap;">${safeReceipt}</pre>`;
  await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(printHtml)}`);
  const printOptions = isA4Half
    ? { silent: false, printBackground: false, pageSize: "A4", margins: { marginType: "none" } }
    : { silent: false, printBackground: false };
  const result = await new Promise((resolve) => {
    printWindow.webContents.print(printOptions, (success, failureReason) => {
      resolve({ success, failureReason: failureReason || "" });
    });
  });
  printWindow.close();
  return result;
});

ipcMain.handle("nexus-serial:list", async () => {
  return SerialPort.list();
});

ipcMain.handle("nexus-serial:open", async (_event, options) => {
  const portPath = String(options?.path ?? "");
  const baudRate = Number(options?.baudRate ?? 9600);

  if (!portPath) {
    throw new Error("Porta serial nao informada.");
  }

  if (openSerialPorts.has(portPath)) {
    return true;
  }

  const port = new SerialPort({ path: portPath, baudRate, autoOpen: false });

  await new Promise((resolve, reject) => {
    port.open((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(true);
    });
  });

  port.on("data", (data) => emitSerialData(portPath, data));
  port.on("error", (error) => emitSerialError(portPath, error));
  port.on("close", () => openSerialPorts.delete(portPath));
  openSerialPorts.set(portPath, port);
  return true;
});

ipcMain.handle("nexus-serial:write", async (_event, pathName, value) => {
  const port = openSerialPorts.get(pathName);

  if (!port) {
    throw new Error("Porta serial nao esta aberta.");
  }

  await new Promise((resolve, reject) => {
    port.write(String(value), (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(true);
    });
  });

  return true;
});

ipcMain.handle("nexus-serial:close", async (_event, pathName) => {
  const port = openSerialPorts.get(pathName);

  if (!port) {
    return true;
  }

  await new Promise((resolve) => {
    port.close(() => resolve(true));
  });

  openSerialPorts.delete(pathName);
  return true;
});

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  startTefBridgeServer();
  setupDevicePermissions();
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("second-instance", () => {
  if (!mainWindowRef) return;
  if (mainWindowRef.isMinimized()) mainWindowRef.restore();
  mainWindowRef.focus();
});

app.on("window-all-closed", () => {
  for (const port of openSerialPorts.values()) {
    try {
      port.close();
    } catch {
      // best effort on shutdown
    }
  }
  if (pdvSyncServerRef) {
    pdvSyncServerRef.close();
    pdvSyncServerRef = null;
    pdvSyncServerMeta = null;
  }
  if (tefBridgeServerRef) {
    tefBridgeServerRef.close();
    tefBridgeServerRef = null;
  }

  if (process.platform !== "darwin") {
    app.quit();
  }
});
