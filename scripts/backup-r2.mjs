#!/usr/bin/env node
// Uso: node scripts/backup-r2.mjs agora | listar | restaurar CHAVE ARQUIVO_DE_SAIDA
import path from "node:path";
import { DEFAULT_DB_PATH, openDatabase } from "../server/db.mjs";
import { createBackupService } from "../server/backup-r2.mjs";

const dbPath = path.resolve(process.env.PULSO_DB_PATH || DEFAULT_DB_PATH);
const [cmd, a, b] = process.argv.slice(2);
const db = openDatabase(dbPath);
const svc = createBackupService(db, { dataDir: path.dirname(dbPath) });
try {
  if (cmd === "agora") console.log(await svc.runNow());
  else if (cmd === "listar") console.log((await svc.list()).join("\n") || "(vazio)");
  else if (cmd === "restaurar" && a && b) console.log("Restaurado em", await svc.restoreTo(a, path.resolve(b)));
  else console.log("Uso: node scripts/backup-r2.mjs agora | listar | restaurar CHAVE ARQUIVO_DE_SAIDA");
} catch (err) {
  console.error("Erro:", err.message);
  process.exitCode = 1;
}
