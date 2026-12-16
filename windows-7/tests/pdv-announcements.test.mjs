import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createRequire } from "node:module";

const desktop = new URL("../apps/nexus-desktop/", import.meta.url);
const source = (name) => fs.readFileSync(new URL(name, desktop), "utf8");
const { createAnnouncementsService, registerAnnouncementsIpc, httpFetch, POPUP_INTERVAL_MS } = createRequire(import.meta.url)("../apps/nexus-desktop/pdv-announcements.cjs");
const id = (n) => `aviso-00000000-0000-4000-8000-00000000000${n}`;
const notice = (n, kind = "OFFER") => ({ id: id(n), kind, title: `Aviso ${n}`, body: "Mensagem", popup: true, publishedAt: "2026-12-15T10:00:00.000Z", endsAt: null });

async function setup(t, { report = false, offline = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-avisos-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctx = { time: Date.parse("2026-12-16T12:00:00Z"), requests: [], opened: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      ctx.requests.push({ line: `${req.method} ${req.url}`, body });
      res.end(JSON.stringify({ announcements: [notice(1), notice(2, "INFO")] }));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  ctx.service = createAnnouncementsService({
    product: "PDV_NEXUS", productName: "PDV Nexus", version: "2.0.11",
    endpoint: offline ? "http://127.0.0.1:1" : `http://127.0.0.1:${server.address().port}`,
    statePath: path.join(dir, "avisos.json"), now: () => ctx.time, canReport: () => report, countUsage: true,
    openExternal: async (url) => { ctx.opened.push(url); },
    fetchImpl: httpFetch // mesmo caminho usado no Electron 22 do Windows 7 e 8
  });
  return ctx;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

test("avisos: consulta sem fetch envia só sistema, versão e a marca do dia e abre um popup por semana", async (t) => {
  const c = await setup(t);
  const view = await c.service.current({ manager: true });
  assert.deepEqual(c.requests.map((x) => x.line), ["GET /v1/announcements?product=PDV_NEXUS&version=2.0.11&first=1"]);
  assert.equal(view.popupId, id(1));
  c.service.popupShown(id(1));
  assert.equal(c.service.snapshot({ manager: true }).popupId, null);
  c.time += POPUP_INTERVAL_MS;
  assert.equal(c.service.snapshot({ manager: true }).popupId, id(2));
});

test("avisos: contagem respeita a autorização de métricas", async (t) => {
  const off = await setup(t), on = await setup(t, { report: true });
  for (const c of [off, on]) { await c.service.current({ manager: true }); await c.service.interest(id(1)); await settle(); }
  assert.equal(off.requests.length, 1);
  assert.ok(on.requests.length > 1);
  for (const item of on.requests.slice(1)) assert.deepEqual(Object.keys(JSON.parse(item.body)).sort(), ["event", "product", "receiptId", "version"]);
  assert.match(off.opened[0], /^https:\/\/wa\.me\/5516982338805\?text=/);
});

test("avisos: sem internet devolve lista vazia sem erro", async (t) => {
  const c = await setup(t, { offline: true });
  assert.deepEqual(await c.service.current({ manager: true }), { items: [], unread: 0, popupId: null, offersEnabled: true });
});

test("avisos: canais do preload existem, módulo é empacotado e popup não abre no caixa", () => {
  const handlers = new Set();
  registerAnnouncementsIpc({ ipcMain: { handle: (name) => handlers.add(name) }, service: {}, isTrustedSender: () => true });
  const used = [...source("preload.cjs").matchAll(/"(artisys:announcements:[a-z]+)"/g)].map((x) => x[1]);
  assert.deepEqual(new Set(used), handlers);
  assert.match(source("electron-builder.cjs"), /"pdv-announcements\.cjs"/);
  const decor = fs.readFileSync(new URL("../apps/pdv-demo/src/AnnouncementsDecor.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(/POPUP_ROUTES = new Set\(\[([^\]]+)/.exec(decor)[1], /caixa|fechamento|balanca/);
});
