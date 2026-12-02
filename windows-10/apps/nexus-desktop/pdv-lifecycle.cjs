const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { spawn } = require("node:child_process");

function normalizeVersion(value) {
  return String(value || "0.0.0").trim().replace(/^v/i, "").split("-")[0].split("+")[0];
}

function compareVersions(a, b) {
  const left = normalizeVersion(a).split(".").map((part) => Number(part) || 0);
  const right = normalizeVersion(b).split(".").map((part) => Number(part) || 0);
  const length = Math.max(left.length, right.length, 3);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function safeFilePart(value) {
  return String(value || "unknown").replace(/[^a-z0-9._-]+/gi, "-");
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function preparePdvVersionMigration({ DatabaseSync, dbPath, backupDir, currentVersion }) {
  if (!DatabaseSync) return { status: "sqlite-unavailable" };
  if (!fs.existsSync(dbPath)) return { status: "new-installation" };

  const db = new DatabaseSync(dbPath);
  let previousVersion = null;
  let backupPath = null;

  try {
    db.exec(`CREATE TABLE IF NOT EXISTS pdv_meta (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
    previousVersion = db.prepare("SELECT value FROM pdv_meta WHERE name = ?").get("installed-pdv-version")?.value || null;
    if (previousVersion === currentVersion) {
      return { status: "already-current", previousVersion, currentVersion };
    }

    ensureDir(backupDir);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = path.join(
      backupDir,
      `pdv-nexus-${safeFilePart(previousVersion || "unknown")}-to-${safeFilePart(currentVersion)}-${timestamp}.sqlite`
    );
    // Raw fs.copyFileSync(dbPath) drops uncheckpointed WAL transactions.
    // VACUUM INTO creates a consistent SQLite snapshot while preserving the live database.
    const temporaryBackupPath = backupPath + ".tmp";
    try {
      const quotedPath = temporaryBackupPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${quotedPath}'`);
      const backupDb = new DatabaseSync(temporaryBackupPath, { readOnly: true });
      try {
        const integrity = backupDb.prepare("PRAGMA quick_check").get();
        if (String(integrity?.quick_check || Object.values(integrity || {})[0] || "") !== "ok") {
          throw new Error("Backup SQLite não passou na verificação de integridade.");
        }
      } finally {
        backupDb.close();
      }
      fs.renameSync(temporaryBackupPath, backupPath);
    } catch (error) {
      try { fs.unlinkSync(temporaryBackupPath); } catch {}
      throw error;
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`INSERT INTO pdv_meta (name, value) VALUES (?, ?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value`)
        .run("installed-pdv-version", currentVersion);
      db.prepare(`INSERT INTO pdv_meta (name, value) VALUES (?, ?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value`)
        .run(`upgrade-from:${currentVersion}`, previousVersion || "unknown");
      db.prepare(`INSERT INTO pdv_meta (name, value) VALUES (?, ?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value`)
        .run(`upgrade-backup:${currentVersion}`, backupPath);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return { status: "migrated", previousVersion, currentVersion, backupPath };
  } finally {
    try { db.close(); } catch { /* ignore close failures during shutdown */ }
  }
}

function requestBuffer(url, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) return reject(new Error("Muitos redirecionamentos ao buscar atualização."));
    const request = https.get(url, {
      headers: {
        "User-Agent": "PDV-Nexus-Updater",
        Accept: "application/json, application/octet-stream;q=0.9, */*;q=0.8"
      }
    }, (response) => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume();
        const nextUrl = new URL(response.headers.location, url).toString();
        requestBuffer(nextUrl, redirectCount + 1).then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`Falha HTTP ${status} ao buscar atualização.`));
        return;
      }
      const chunks = [];
      response.on("error", reject);
      response.on("aborted", () => reject(new Error("Resposta de atualização interrompida.")));
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve(Buffer.concat(chunks)));
    });
    request.on("error", reject);
    request.setTimeout(30000, () => request.destroy(new Error("Tempo esgotado ao buscar atualização.")));
  });
}

async function downloadToFile(url, targetPath, redirectCount = 0) {
  if (redirectCount > 5) throw new Error("Muitos redirecionamentos ao baixar a atualização.");
  const response = await new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "User-Agent": "PDV-Nexus-Updater" } }, resolve);
    request.once("error", reject);
    request.setTimeout(30000, () => request.destroy(new Error("Tempo esgotado ao baixar a atualização.")));
  });
  const status = response.statusCode || 0;
  if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
    response.resume();
    return downloadToFile(new URL(response.headers.location, url).toString(), targetPath, redirectCount + 1);
  }
  if (status < 200 || status >= 300) {
    response.resume();
    throw new Error(`Falha HTTP ${status} ao baixar a atualização.`);
  }
  ensureDir(path.dirname(targetPath));
  try {
    await pipeline(response, fs.createWriteStream(targetPath));
  } catch (error) {
    try { await fs.promises.rm(targetPath, { force: true }); } catch {}
    throw error;
  }
  return targetPath;
}

async function sha256FileAsync(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function selectArtifact(manifest, channel, runtimeArch = process.arch) {
  const artifact = manifest?.artifacts?.[channel];
  if (!artifact) throw new Error(`Canal de atualização não encontrado: ${channel}`);
  if (artifact.arch && artifact.arch !== runtimeArch) {
    throw new Error(`Arquitetura incompatível: pacote ${artifact.arch}, sistema ${runtimeArch}.`);
  }
  if (!artifact.url || !artifact.sha256 || !artifact.file) {
    throw new Error("Manifesto de atualização incompleto.");
  }
  return artifact;
}

function appendUpdaterLog(logPath, message) {
  try {
    ensureDir(path.dirname(logPath));
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, "utf8");
  } catch {
    // updater logging must never block the PDV
  }
}

function powershellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function launchWindowsInstaller(installerPath, { spawnImpl = spawn } = {}) {
  const command = `$ErrorActionPreference = 'Stop'; Start-Process -FilePath ${powershellLiteral(installerPath)} -Verb RunAs`;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
        { windowsHide: true, stdio: "ignore" }
      );
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    const rejectOnce = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    child.once("error", rejectOnce);
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve({ code: 0 });
        return;
      }

      const error = new Error("O Windows não conseguiu iniciar o instalador da atualização.");
      error.code = "PDV_INSTALLER_LAUNCH_FAILED";
      error.exitCode = code;
      error.signal = signal;
      reject(error);
    });
  });
}

function formatUpdaterErrorDetail(error) {
  const code = error?.code;
  if (code === "EACCES" || code === "EPERM" || code === "PDV_INSTALLER_LAUNCH_FAILED") {
    return "O Windows impediu a abertura do instalador. O PDV continuará aberto e seus dados não foram alterados. Tente novamente e confirme a solicitação de permissão do Windows (UAC).";
  }
  return "Não foi possível concluir a atualização automática. O PDV continuará aberto e seus dados não foram alterados. Tente novamente em alguns minutos.";
}

async function startPdvAutoUpdater({ app, dialog, channel, manifestUrl }) {
  if (!app?.isPackaged || !channel || !manifestUrl) return { status: "disabled" };

  const logPath = path.join(app.getPath("userData"), "pdv-updater.log");
  let userAccepted = false;
  try {
    appendUpdaterLog(logPath, `Verificando canal ${channel} a partir da versão ${app.getVersion()}.`);
    const manifest = JSON.parse((await requestBuffer(manifestUrl)).toString("utf8"));
    if (!manifest?.version || compareVersions(manifest.version, app.getVersion()) <= 0) {
      appendUpdaterLog(logPath, "Nenhuma atualização disponível.");
      return { status: "current", version: app.getVersion() };
    }

    const artifact = selectArtifact(manifest, channel);
    const response = await dialog.showMessageBox({
      type: "info",
      title: "Atualização do PDV Nexus",
      message: `A versão ${manifest.version} está disponível.`,
      detail: "O instalador só será baixado após sua autorização. O download será verificado antes da instalação; seus dados locais serão preservados e um backup será criado.",
      buttons: ["Baixar e instalar", "Depois"],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    });
    if (response.response !== 0) {
      appendUpdaterLog(logPath, "Download da atualização adiado pelo usuário.");
      return { status: "deferred", version: manifest.version };
    }

    userAccepted = true;
    const updateDir = ensureDir(path.join(app.getPath("temp"), "pdv-nexus-updates", safeFilePart(manifest.version)));
    const installerPath = path.join(updateDir, path.basename(artifact.file));
    await downloadToFile(artifact.url, installerPath);

    const actualHash = (await sha256FileAsync(installerPath)).toLowerCase();
    const expectedHash = String(artifact.sha256).toLowerCase();
    if (actualHash !== expectedHash) {
      try { fs.unlinkSync(installerPath); } catch { /* ignore */ }
      throw new Error("O SHA-256 do instalador baixado não confere com o manifesto.");
    }

    appendUpdaterLog(logPath, `Atualização ${manifest.version} validada em ${installerPath}.`);
    await launchWindowsInstaller(installerPath);
    appendUpdaterLog(logPath, `Instalador ${manifest.version} iniciado com elevação do Windows.`);
    app.quit();
    return { status: "installing", version: manifest.version };
  } catch (error) {
    appendUpdaterLog(logPath, `Falha: ${error?.stack || error?.message || String(error)}`);
    // Automatic check failures must never interrupt a cashier.
    if (!userAccepted) return { status: "error", error: error?.message || String(error) };
    try {
      await dialog?.showMessageBox?.({
        type: "error",
        title: "Atualização do PDV Nexus",
        message: "Não foi possível iniciar a atualização.",
        detail: formatUpdaterErrorDetail(error),
        buttons: ["OK"],
        defaultId: 0,
        noLink: true
      });
    } catch {
      // A falha do aviso não pode encerrar o PDV.
    }
    return { status: "error", error: error?.message || String(error) };
  }
}

module.exports = {
  compareVersions,
  formatUpdaterErrorDetail,
  launchWindowsInstaller,
  preparePdvVersionMigration,
  selectArtifact,
  sha256File,
  startPdvAutoUpdater
};
