/**
 * Painel da Nexium (linha de comando, sem dependências).
 *   node nexium/painel.mjs            -> mostra o estado de cada clínica
 *   node nexium/painel.mjs atualizar  -> manda "Implantar" no Easypanel para todas e mostra o estado depois
 * Lê nexium/clientes.json (copie de clientes.exemplo.json). Esse arquivo tem segredos: não suba para o GitHub.
 */
import fs from "node:fs";

const arquivo = new URL("./clientes.json", import.meta.url);
if (!fs.existsSync(arquivo)) {
  console.error("Falta o arquivo nexium/clientes.json (copie de clientes.exemplo.json e preencha).");
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(arquivo, "utf8"));
const base = String(cfg.easypanel || "").replace(/\/$/, "");
const horaBR = (iso) => (iso ? new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "—");

async function estado(c) {
  try {
    const r = await fetch(`${c.url.replace(/\/$/, "")}/api/saude`, {
      headers: { Authorization: `Bearer ${c.tokenSaude}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status === 404) return { no_ar: true, aviso: "sem token de saúde configurado (PULSO_NEXIUM_TOKEN)" };
    if (!r.ok) return { no_ar: false, aviso: `HTTP ${r.status}` };
    return { no_ar: true, ...(await r.json()) };
  } catch (err) {
    return { no_ar: false, aviso: String(err?.message || err) };
  }
}

async function implantar(c) {
  const r = await fetch(`${base}/api/trpc/services.app.deployService`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.chaveApi}`, "Content-Type": "application/json" },
    body: JSON.stringify({ json: { projectName: c.projeto, serviceName: c.servico, forceRebuild: true } }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`Easypanel respondeu ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function mostrar() {
  for (const c of cfg.clientes) {
    const s = await estado(c);
    const bk = s.backup || {};
    const linhas = [
      `${s.no_ar ? "🟢" : "🔴"} ${c.nome}`,
      s.no_ar && s.pacote ? `   versão ${s.pacote}${s.versao ? ` (${s.versao.slice(0, 7)})` : ""}` : null,
      s.backup ? `   backup: ${bk.configurado ? (bk.erro ? `⚠ erro: ${bk.erro}` : `último em ${horaBR(bk.ultimoEm)}`) : "⚠ NÃO configurado"}` : null,
      ...(s.clinicas || []).map((k) => `   WhatsApp ${k.nome}: ${k.whatsapp}`),
      s.aviso ? `   ${s.aviso}` : null,
    ].filter(Boolean);
    console.log(linhas.join("\n"));
  }
}

if (process.argv[2] === "atualizar") {
  for (const c of cfg.clientes) {
    try {
      await implantar(c);
      console.log(`⏳ implantação iniciada: ${c.nome}`);
    } catch (err) {
      console.log(`🔴 ${c.nome}: ${err.message}`);
    }
  }
  console.log("\nAguardando 90 segundos para o build terminar...\n");
  await new Promise((r) => setTimeout(r, 90_000));
}
await mostrar();
