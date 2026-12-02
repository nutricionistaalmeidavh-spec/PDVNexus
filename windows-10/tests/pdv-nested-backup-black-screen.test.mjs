import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";

// Regressão da tela preta (dez/2026): backups automáticos aninhados cresciam
// exponencialmente a cada venda até o renderer morrer por memória.

const main = fs.readFileSync(new URL("../apps/nexus-desktop/main.cjs", import.meta.url), "utf8");
const slice = (from, to) => {
  const start = main.indexOf(from);
  const end = main.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `trecho ausente: ${from}`);
  return main.slice(start, end);
};
const logs = [];
const ctx = { Error, JSON, Number, String, Array, Map, appendPdvSqliteLog: (event, detail) => logs.push(`${event} ${detail}`) };
const fns = vm.runInNewContext(
  "function parsePdvJson(value, fallback) { try { return JSON.parse(value); } catch { return fallback; } }\n" +
  slice("const PDV_MAX_BACKUP_SNAPSHOT_CHARS", "// --- fim do saneamento ---") +
  slice("const PDV_OVERSIZED_ROW_CHARS", "\nfunction loadPdvStoreSnapshot(") +
  slice("function writePdvStateToTables(", "\nfunction sendJson(") +
  "\n({ sanitizePdvStateBackups, shrinkOversizedPdvBackupRows, writePdvStateToTables, readPdvStateFromTables });",
  ctx
);

function createDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
  CREATE TABLE pdv_store (store_key TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL, updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE pdv_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE pdv_products (store_key TEXT NOT NULL, product_code TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(store_key, product_code));
  CREATE TABLE pdv_customers (store_key TEXT NOT NULL, customer_id TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(store_key, customer_id));
  CREATE TABLE pdv_sales (store_key TEXT NOT NULL, sale_number TEXT NOT NULL, finalized_at TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(store_key, sale_number));
  CREATE TABLE pdv_sale_items (store_key TEXT NOT NULL, sale_number TEXT NOT NULL, item_index INTEGER NOT NULL, product_code TEXT, product_name TEXT, quantity REAL, total_price REAL, PRIMARY KEY(store_key,sale_number,item_index));
  CREATE TABLE pdv_cancelled_sales (store_key TEXT NOT NULL, sale_number TEXT NOT NULL, finalized_at TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(store_key,sale_number));
  CREATE TABLE pdv_inventory_movements (store_key TEXT NOT NULL, movement_id TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(store_key,movement_id));
  CREATE TABLE pdv_settings (store_key TEXT NOT NULL, setting_name TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(store_key,setting_name));
  `);
  return db;
}

// Reproduz o comportamento até a 2.0.7: o snapshot do backup inclui os backups atuais.
function bloatedState(sales) {
  const base = {
    catalogProducts: Array.from({ length: 200 }, (_, i) => ({ productCode: `P${i}`, productName: `Produto "${i}"`, stock: 10, unitPrice: 9.9 })),
    registeredCustomers: [{ id: "CLI-1", name: "Cliente" }],
    completedSales: [], cashSession: null, paymentOptions: [], deviceConfig: {}
  };
  let autoBackups = [];
  for (let n = 1; n <= sales; n++) {
    base.completedSales.push({ number: String(n), finalizedAt: "2026-12-02", netTotal: 10, items: [{ productCode: "P1", productName: "Produto", quantity: 1, totalPrice: 10 }] });
    const snapshotJson = JSON.stringify({ ...base, extensions: { autoBackups } });
    autoBackups = [{ id: `BKP-${n}`, createdAt: new Date(Date.UTC(2026, 11, 2, 0, n)).toISOString(), reason: "sale-finalized", snapshotJson }, ...autoBackups].slice(0, 7);
  }
  return { ...base, extensions: { cancelledSales: [], inventoryMovements: [], autoBackups } };
}

test("backups aninhados crescem exponencialmente (reprodução do gatilho)", () => {
  const small = JSON.stringify(bloatedState(4)).length;
  const big = JSON.stringify(bloatedState(8)).length;
  assert.ok(big > small * 20, `esperado crescimento explosivo, veio ${small} -> ${big}`);
});

test("leitura remove o aninhamento sem perder vendas nem produtos", () => {
  const db = createDb();
  fns.writePdvStateToTables(db, "loja", bloatedState(8), "2026-12-02T00:00:00Z");
  const before = JSON.stringify(fns.readPdvStateFromTables(db, "loja")).length;
  const { state, changed } = fns.sanitizePdvStateBackups(fns.readPdvStateFromTables(db, "loja"));
  assert.equal(changed, true);
  assert.equal(state.completedSales.length, 8);
  assert.equal(state.catalogProducts.length, 200);
  assert.equal(state.extensions.autoBackups.length, 7);
  for (const backup of state.extensions.autoBackups) {
    const inner = JSON.parse(backup.snapshotJson);
    assert.deepEqual(inner.extensions.autoBackups, [], "backup não pode conter outros backups");
    assert.ok(Array.isArray(inner.completedSales));
  }
  const after = JSON.stringify(state).length;
  assert.ok(after < before / 20, `esperado encolher muito: ${before} -> ${after}`);
  // Idempotente: um estado limpo não muda de novo.
  assert.equal(fns.sanitizePdvStateBackups(state).changed, false);
});

test("linha gigante é encolhida dentro do SQLite antes de chegar ao JS", () => {
  const db = createDb();
  const state = bloatedState(10); // ~100+ MB, acima do limite de 48 MB
  fns.writePdvStateToTables(db, "loja", state, "2026-12-02T00:00:00Z");
  const sizeBefore = db.prepare("SELECT length(payload_json) AS n FROM pdv_settings WHERE store_key='loja' AND setting_name='extensions'").get().n;
  assert.ok(sizeBefore > 48 * 1024 * 1024, `fixture deveria ser grande: ${sizeBefore}`);
  assert.equal(fns.shrinkOversizedPdvBackupRows(db, "loja"), true);
  const ext = db.prepare("SELECT length(payload_json) AS n FROM pdv_settings WHERE store_key='loja' AND setting_name='extensions'").get().n;
  const mirror = db.prepare("SELECT length(snapshot_json) AS n FROM pdv_store WHERE store_key='loja'").get().n;
  assert.ok(ext < 1024 * 1024 && mirror < 1024 * 1024, `ext=${ext} mirror=${mirror}`);
  const loaded = fns.readPdvStateFromTables(db, "loja");
  assert.equal(loaded.completedSales.length, 10);
  assert.equal(loaded.catalogProducts.length, 200);
  assert.deepEqual(loaded.extensions.autoBackups, []);
  assert.ok(logs.some((line) => line.startsWith("load.backups.shrunk")));
  assert.equal(fns.shrinkOversizedPdvBackupRows(db, "loja"), false);
});
