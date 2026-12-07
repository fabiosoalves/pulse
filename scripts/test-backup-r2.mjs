import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const B = await import("../server/backup-r2.mjs");
const { openDatabase } = await import("../server/db.mjs");

// Cifra
const blob = B.encryptBuffer(Buffer.from("dado de paciente"), "senha-forte");
assert.ok(!blob.includes(Buffer.from("paciente")));
assert.equal(B.decryptBuffer(blob, "senha-forte").toString(), "dado de paciente");
assert.throws(() => B.decryptBuffer(blob, "outra"), /Senha errada/);
assert.throws(() => B.encryptBuffer(Buffer.from("x"), ""), /PULSO_BACKUP_PASSPHRASE/);

// Assinatura: exemplo oficial da documentação da AWS (GET Object com Range).
const auth = B.signRequest({
  method: "GET",
  url: "https://examplebucket.s3.amazonaws.com/test.txt",
  headers: {
    host: "examplebucket.s3.amazonaws.com",
    range: "bytes=0-9",
    "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "x-amz-date": "20130524T000000Z",
  },
  payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  amzDate: "20130524T000000Z",
});
assert.match(auth, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);

// Sem configuração completa: não roda
assert.equal(B.readBackupConfig({}).ok, false);
assert.equal(B.readBackupConfig({ PULSO_BACKUP_HOUR: "" }).hour, 3);

// Fluxo completo com um "R2" falso em memória
const objects = new Map();
const fakeFetch = async (url, init = {}) => {
  const u = new URL(url);
  assert.ok(String(init.headers.authorization).startsWith("AWS4-HMAC-SHA256 Credential=KEY/"));
  const key = decodeURIComponent(u.pathname.replace(/^\/bucket\/?/, ""));
  const ok = (body = "") => ({ ok: true, status: 200, text: async () => body, arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(body)) });
  if (init.method === "PUT") { objects.set(key, Buffer.from(init.body)); return ok(); }
  if (init.method === "DELETE") { objects.delete(key); return ok(); }
  if (u.searchParams.get("list-type") === "2") {
    const prefix = u.searchParams.get("prefix");
    return ok(`<ListBucketResult><IsTruncated>false</IsTruncated>${[...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}</ListBucketResult>`);
  }
  return ok(objects.get(key));
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-bk-"));
const dbPath = path.join(dir, "pulso.sqlite");
const db = openDatabase(dbPath);
db.exec("CREATE TABLE IF NOT EXISTS teste_backup (v TEXT); INSERT INTO teste_backup VALUES ('ola');");
fs.mkdirSync(path.join(dir, "exames"));
fs.writeFileSync(path.join(dir, "exames", "a.txt"), "exame");
const env = { PULSO_BACKUP_ENDPOINT: "https://x.r2.cloudflarestorage.com", PULSO_BACKUP_BUCKET: "bucket", PULSO_BACKUP_ACCESS_KEY_ID: "KEY", PULSO_BACKUP_SECRET_ACCESS_KEY: "SECRET", PULSO_BACKUP_PASSPHRASE: "senha-forte", PULSO_BACKUP_PREFIX: "clinica-x", PULSO_BACKUP_RETENTION_DAYS: "30" };
const svc = B.createBackupService(db, { dataDir: dir, dbPath, env, fetchImpl: fakeFetch, log: {} });

// objeto antigo (deve ser apagado) e um fora do prefixo (nunca tocado)
objects.set("clinica-x/2020-01-01/banco-0300.sqlite.gz.enc", Buffer.from("velho"));
objects.set("outra-clinica/2020-01-01/banco.enc", Buffer.from("de outro"));

const r = await svc.runNow({ now: new Date("2026-12-07T12:00:00Z") });
assert.equal(r.pruned, 1);
assert.ok(objects.has("outra-clinica/2020-01-01/banco.enc"), "não toca fora do prefixo");
const keys = await svc.list();
assert.equal(keys.length, 2);
const dbKey = keys.find((k) => k.includes("banco-"));
const out = path.join(dir, "restaurado.sqlite");
await svc.restoreTo(dbKey, out);
const restored = openDatabase(out);
assert.equal(restored.prepare("SELECT v FROM teste_backup").get().v, "ola");
const tarKey = keys.find((k) => k.includes("arquivos-"));
const tarOut = path.join(dir, "arq.tar.gz");
await svc.restoreTo(tarKey, tarOut);
assert.ok(zlib.gunzipSync(fs.readFileSync(tarOut)).includes("exame"));
assert.equal(svc.status().lastDay, "2026-12-07");
console.log("BACKUP: TODOS OS TESTES PASSARAM");
