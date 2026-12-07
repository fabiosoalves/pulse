/**
 * Backup automático para o Cloudflare R2 (ou qualquer armazenamento compatível com S3).
 *
 * - Uma cópia por dia, na hora escolhida (horário de Brasília): banco SQLite + pastas de exames e mídia.
 * - Tudo é CIFRADO aqui, antes de sair do servidor (AES-256-GCM, senha em PULSO_BACKUP_PASSPHRASE).
 *   Sem a senha ninguém lê o backup, nem a Cloudflare. GUARDE ESSA SENHA fora do servidor: sem ela não há restauração.
 * - Sem senha configurada, o backup NÃO roda (nunca sobe dado de paciente sem cifrar).
 * - Apaga do R2 o que passou do prazo (padrão 30 dias), só dentro do prefixo desta clínica.
 * - Sem dependências: a assinatura S3 (SigV4) é feita com node:crypto.
 *
 * Variáveis: PULSO_BACKUP_ENDPOINT, PULSO_BACKUP_BUCKET, PULSO_BACKUP_ACCESS_KEY_ID,
 * PULSO_BACKUP_SECRET_ACCESS_KEY, PULSO_BACKUP_PASSPHRASE, PULSO_BACKUP_PREFIX (um por clínica),
 * PULSO_BACKUP_RETENTION_DAYS (30), PULSO_BACKUP_HOUR (3).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";

const MAGIC = Buffer.from("CFB1");

// ---------------------------------------------------------------------------
// Cifra
// ---------------------------------------------------------------------------

export function encryptBuffer(plain, passphrase) {
  if (!passphrase) throw new Error("Defina PULSO_BACKUP_PASSPHRASE.");
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, body, cipher.getAuthTag()]);
}

export function decryptBuffer(blob, passphrase) {
  if (!passphrase) throw new Error("Defina PULSO_BACKUP_PASSPHRASE.");
  if (blob.length < 4 + 16 + 12 + 16 || !blob.subarray(0, 4).equals(MAGIC)) {
    throw new Error("Arquivo não é um backup do ClinicFlow.");
  }
  const salt = blob.subarray(4, 20);
  const iv = blob.subarray(20, 32);
  const tag = blob.subarray(blob.length - 16);
  const body = blob.subarray(32, blob.length - 16);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Error("Senha errada ou arquivo corrompido.");
  }
}

// ---------------------------------------------------------------------------
// S3 / R2 com assinatura SigV4
// ---------------------------------------------------------------------------

const sha256hex = (data) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
const encodeRfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Cabeçalho Authorization (AWS Signature V4). `headers` já deve ter host, x-amz-date e x-amz-content-sha256. */
export function signRequest({ method, url, headers, payloadHash, region, service = "s3", accessKeyId, secretAccessKey, amzDate }) {
  const u = new URL(url);
  const canonicalUri = u.pathname
    .split("/")
    .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
    .join("/");
  const query = [...u.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonical = [method, canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonical)].join("\n");
  const kDate = hmac(`AWS4${secretAccessKey}`, day);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(toSign).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

function parseHour(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return 3;
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : 3;
}

export function readBackupConfig(env = process.env) {
  const cfg = {
    endpoint: String(env.PULSO_BACKUP_ENDPOINT || "").replace(/\/+$/, ""),
    bucket: String(env.PULSO_BACKUP_BUCKET || ""),
    accessKeyId: String(env.PULSO_BACKUP_ACCESS_KEY_ID || ""),
    secretAccessKey: String(env.PULSO_BACKUP_SECRET_ACCESS_KEY || ""),
    passphrase: String(env.PULSO_BACKUP_PASSPHRASE || ""),
    prefix: String(env.PULSO_BACKUP_PREFIX || "clinicflow").replace(/^\/+|\/+$/g, "") || "clinicflow",
    retentionDays: Math.max(1, Number(env.PULSO_BACKUP_RETENTION_DAYS) || 30),
    hour: parseHour(env.PULSO_BACKUP_HOUR),
  };
  const missing = [];
  if (!cfg.endpoint) missing.push("PULSO_BACKUP_ENDPOINT");
  if (!cfg.bucket) missing.push("PULSO_BACKUP_BUCKET");
  if (!cfg.accessKeyId) missing.push("PULSO_BACKUP_ACCESS_KEY_ID");
  if (!cfg.secretAccessKey) missing.push("PULSO_BACKUP_SECRET_ACCESS_KEY");
  if (!cfg.passphrase) missing.push("PULSO_BACKUP_PASSPHRASE");
  return { ...cfg, ok: missing.length === 0, missing };
}

function createS3(cfg, fetchImpl = fetch) {
  async function call(method, key, { query = "", body = null } = {}) {
    const url = `${cfg.endpoint}/${cfg.bucket}${key ? `/${key.split("/").map(encodeRfc3986).join("/")}` : ""}${query ? `?${query}` : ""}`;
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const payloadHash = sha256hex(body || "");
    // "host" entra na assinatura, mas quem põe no envio é o próprio fetch.
    const headers = { "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
    headers.authorization = signRequest({
      method,
      url,
      headers: { host: new URL(url).host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate },
      payloadHash,
      region: "auto",
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      amzDate,
    });
    const res = await fetchImpl(url, { method, headers, body: body || undefined });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`R2 ${method} ${res.status}: ${text.slice(0, 200)}`);
    }
    return res;
  }
  return {
    put: (key, body) => call("PUT", key, { body }),
    get: async (key) => Buffer.from(await (await call("GET", key)).arrayBuffer()),
    del: (key) => call("DELETE", key),
    async list(prefix) {
      const keys = [];
      let token = "";
      do {
        const q = `list-type=2&prefix=${encodeRfc3986(prefix)}${token ? `&continuation-token=${encodeRfc3986(token)}` : ""}`;
        const xml = await (await call("GET", "", { query: q })).text();
        for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? (xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/) || [])[1] || "" : "";
      } while (token);
      return keys;
    },
  };
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

const spDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(d);
const spHour = (d = new Date()) =>
  Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", hour12: false }).format(d)) % 24;

function tarGz(parentDir, names) {
  return new Promise((resolve, reject) => {
    const p = spawn("tar", ["-czf", "-", "-C", parentDir, ...names]);
    const chunks = [];
    let err = "";
    p.stdout.on("data", (c) => chunks.push(c));
    p.stderr.on("data", (c) => (err += c));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar falhou: ${err.slice(0, 200)}`))));
  });
}

export function createBackupService(db, { dataDir, dbPath, env = process.env, log = console, fetchImpl = fetch } = {}) {
  const stateFile = path.join(dataDir, "backup-state.json");
  let running = false;
  let timer = null;

  const readState = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {
      return {};
    }
  };
  const writeState = (s) => {
    try {
      fs.writeFileSync(stateFile, JSON.stringify(s));
    } catch (err) {
      log.error?.("[backup] não gravou o estado:", err?.message || err);
    }
  };

  async function runNow({ now = new Date() } = {}) {
    const cfg = readBackupConfig(env);
    if (!cfg.ok) throw new Error(`Backup não configurado. Falta: ${cfg.missing.join(", ")}.`);
    if (running) throw new Error("Já existe um backup em andamento.");
    running = true;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cf-backup-"));
    try {
      const s3 = createS3(cfg, fetchImpl);
      const day = spDay(now);
      const stamp = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false })
        .format(now)
        .replace(":", "");
      const base = `${cfg.prefix}/${day}`;

      // Cópia consistente do banco (VACUUM INTO funciona com o servidor rodando e com WAL).
      const snap = path.join(tmp, "pulso.sqlite");
      db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
      const dbBlob = encryptBuffer(zlib.gzipSync(fs.readFileSync(snap), { level: 6 }), cfg.passphrase);
      await s3.put(`${base}/banco-${stamp}.sqlite.gz.enc`, dbBlob);
      const uploaded = [`banco-${stamp}.sqlite.gz.enc`];

      // Arquivos (exames, anexos, mídia). Só entra o que existe.
      const names = ["exames", "midia"].filter((n) => fs.existsSync(path.join(dataDir, n)));
      if (names.length) {
        const tar = await tarGz(dataDir, names);
        await s3.put(`${base}/arquivos-${stamp}.tar.gz.enc`, encryptBuffer(tar, cfg.passphrase));
        uploaded.push(`arquivos-${stamp}.tar.gz.enc`);
      }

      const pruned = await prune(s3, cfg, now);
      writeState({ lastDay: day, lastAt: now.toISOString(), uploaded, pruned, error: null });
      log.log?.(`[backup] ok: ${uploaded.join(", ")} (apagou ${pruned} antigos)`);
      return { day, uploaded, pruned };
    } catch (err) {
      writeState({ ...readState(), lastError: String(err?.message || err), lastErrorAt: new Date().toISOString() });
      throw err;
    } finally {
      running = false;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async function prune(s3, cfg, now) {
    const limit = spDay(new Date(now.getTime() - cfg.retentionDays * 86400_000));
    const keys = await s3.list(`${cfg.prefix}/`);
    let n = 0;
    for (const key of keys) {
      const m = key.match(/^[^/]+\/(\d{4}-\d{2}-\d{2})\//);
      // Só apaga dentro do prefixo e com data no nome: nada fora desse padrão é tocado.
      if (m && m[1] < limit && key.startsWith(`${cfg.prefix}/`)) {
        await s3.del(key);
        n += 1;
      }
    }
    return n;
  }

  /** Verifica a cada 10 min: depois da hora escolhida, faz o backup do dia (uma vez só). */
  function start(intervalMs = 10 * 60_000) {
    const cfg = readBackupConfig(env);
    if (!cfg.ok) {
      if (cfg.missing.length < 5) log.warn?.(`[backup] desligado, falta: ${cfg.missing.join(", ")}`);
      return false;
    }
    if (timer) return true;
    const check = () => {
      const now = new Date();
      if (spHour(now) < cfg.hour || readState().lastDay === spDay(now)) return;
      runNow({ now }).catch((err) => log.error?.("[backup] falhou:", err?.message || err));
    };
    timer = setInterval(check, intervalMs);
    timer.unref?.();
    setTimeout(check, 30_000).unref?.();
    return true;
  }

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  async function list() {
    const cfg = readBackupConfig(env);
    if (!cfg.ok) throw new Error(`Backup não configurado. Falta: ${cfg.missing.join(", ")}.`);
    return createS3(cfg, fetchImpl).list(`${cfg.prefix}/`);
  }

  /** Baixa e decifra um item da lista para um arquivo (.sqlite ou .tar.gz). */
  async function restoreTo(key, outFile) {
    const cfg = readBackupConfig(env);
    if (!cfg.ok) throw new Error(`Backup não configurado. Falta: ${cfg.missing.join(", ")}.`);
    const plain = decryptBuffer(await createS3(cfg, fetchImpl).get(key), cfg.passphrase);
    fs.writeFileSync(outFile, key.includes(".sqlite.") ? zlib.gunzipSync(plain) : plain);
    return outFile;
  }

  return { runNow, start, stop, list, restoreTo, status: () => ({ ...readState(), running }) };
}

export { dataDirOf };
function dataDirOf(dbPath) {
  return path.dirname(path.resolve(dbPath));
}
