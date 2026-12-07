import { createMidiaRouter, createMidiaStatic, ensureMidiaSchema } from "./midia.mjs";
import { createGestaoRouter } from "./routes-gestao.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { createActiveClinicMiddleware, createAuthRouter, createRateLimiter, createRequireAuth, hardenInstallation } from "./auth.mjs";
import { createClinicalRedactor, createFilaRouter } from "./fila.mjs";
import { backfillClinicMembers, DEFAULT_DB_PATH, getDb, openDatabase } from "./db.mjs";
import { createAdminRouter } from "./routes-admin.mjs";
import { createGrowthAdminRouter, createPublicApiV1Router } from "./routes-growth.mjs";
import { createPublicRouter, computeAvailableSlots, isProfessionalSlotFree } from "./routes-public.mjs";
import { createSusAdminRouter } from "./routes-sus.mjs";
import { createWhatsAppAdminRouter, createWhatsAppWebhookRouter } from "./routes-whatsapp.mjs";
import { createWhatsAppService } from "./whatsapp.mjs";
import { createRemindersRouter, createRemindersService } from "./lembretes.mjs";
import { createBackupService } from "./backup-r2.mjs";
import { createAiService } from "./ai.mjs";
import { createWhatsAppBookingService } from "./agendamento-wa.mjs";
import { createAtendimentoService } from "./atendimento.mjs";
import { seedDatabase } from "./seed.mjs";
import { ensureSenhaSchema } from "./senhas.mjs";
import { createPrimeiroAcessoRouter, ensurePrimeiroAcessoSchema } from "./primeiro-acesso.mjs";
import {
  buildAllowedOrigins,
  createAuditMiddleware,
  createCsrfGuard,
  getTrustProxySetting,
  isCorsOriginAllowed,
  isDemoEnabled,
  securityHeaders,
} from "./security.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const CLINICA_ASSETS_DIR = path.join(PUBLIC_DIR, "clinica");
const DIST_DIR = path.join(PROJECT_ROOT, "dist");

export function createApp({
  db: providedDb = null,
  dbPath = process.env.PULSO_DB_PATH,
  susDbPath = process.env.PULSO_SUS_DB_PATH,
  datasusDir = process.env.PULSO_DATASUS_DIR,
  autoSeed = true,
  rateLimiter = createRateLimiter(),
  silent = false,
  whatsappDir = undefined,
  examesDir = process.env.PULSO_EXAMES_DIR || path.join(PROJECT_ROOT, "data", "exames"),
  midiaDir = process.env.PULSO_MIDIA_DIR || path.join(PROJECT_ROOT, "data", "midia"),
} = {}) {
  const db = providedDb || (dbPath ? openDatabase(dbPath) : getDb());
  if (autoSeed) {
    // A clinica de exemplo sempre e criada; o login demo (senha publica) so no modo demo.
    seedDatabase(db, { withDemoUser: isDemoEnabled() });
  }
  backfillClinicMembers(db);
  ensurePrimeiroAcessoSchema(db);
  ensureMidiaSchema(db);
  ensureSenhaSchema(db);
  hardenInstallation(db, { log: silent ? {} : console });
  const wa = createWhatsAppService(db, { ...(whatsappDir ? { dataDir: whatsappDir } : {}), log: silent ? {} : console });
  // Antes da IA: o lembrete trata o "SIM"/"NÃO" do paciente primeiro e deixa a conversa em pausa para a IA.
  // Agendamento pelo WhatsApp vem primeiro: assume a conversa (e pausa a IA) quando o paciente quer marcar.
  const booking = createWhatsAppBookingService(db, wa, {
    computeSlots: computeAvailableSlots,
    slotFree: isProfessionalSlotFree,
    publicLink: (clinic) => (process.env.PULSO_PUBLIC_URL ? `${process.env.PULSO_PUBLIC_URL.replace(/\/$/, "")}/c/${clinic.slug}` : ""),
    log: silent ? {} : console,
  });
  const reminders = createRemindersService(db, wa, { log: silent ? {} : console, isBookingActive: booking.hasActiveSession });
  const ai = createAiService(db, wa, { log: silent ? {} : console });
  const team = createAtendimentoService(db, wa, { ai });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", getTrustProxySetting());

  app.use(securityHeaders);

  const extraOrigins = buildAllowedOrigins();
  app.use(
    cors({
      origin(origin, callback) {
        return callback(null, isCorsOriginAllowed(origin, extraOrigins));
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Clinic-Id", "X-API-Key"],
    }),
  );

  // Resultado de exame vem com o arquivo (ate 8 MB) dentro do JSON: limite proprio so nesta rota.
  app.use("/api/admin/exames", express.json({ limit: "12mb" }));
  app.use("/api/admin/anexos", express.json({ limit: "12mb" }));
  app.use("/api/admin/midia", express.json({ limit: "8mb" }));

  // So JSON: sem parser de formulario, um <form> de outro site nao consegue postar na API.
  app.use(
    express.json({
      limit: "2mb",
      // Corpo cru do webhook do WhatsApp: a assinatura da Meta e conferida sobre ele.
      verify: (req, _res, buf) => {
        if (req.originalUrl.startsWith("/api/public/whatsapp/")) req.rawBody = buf;
      },
    }),
  );

  const csrfGuard = createCsrfGuard(extraOrigins);
  app.use("/api/auth", csrfGuard);
  app.use("/api/admin", csrfGuard);
  app.use("/api/admin", createAuditMiddleware(db));

  // Healthcheck
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, service: "pulso", time: new Date().toISOString() });
  });

  // Saúde detalhada para o painel da Nexium. Só responde com o token PULSO_NEXIUM_TOKEN (sem ele, fica desligada).
  app.get("/api/saude", (req, res) => {
    const token = process.env.PULSO_NEXIUM_TOKEN || "";
    const sent = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(sent);
    const b = Buffer.from(token);
    if (!token || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(404).json({ error: "Não encontrado." });
    let backup = { configurado: false };
    try {
      const dir = path.dirname(path.resolve(process.env.PULSO_DB_PATH || DEFAULT_DB_PATH));
      const st = JSON.parse(fs.readFileSync(path.join(dir, "backup-state.json"), "utf8"));
      backup = { configurado: Boolean(process.env.PULSO_BACKUP_BUCKET || process.env.PULSO_BACKUP_ENDPOINT), ultimoEm: st.lastAt || null, erro: st.lastError || null };
    } catch {
      backup = { configurado: Boolean(process.env.PULSO_BACKUP_BUCKET || process.env.PULSO_BACKUP_ENDPOINT), ultimoEm: null, erro: null };
    }
    let lista = [];
    try {
      lista = db.prepare("SELECT id, name, slug FROM clinics WHERE COALESCE(exemplo, 0) = 0").all();
    } catch {
      lista = db.prepare("SELECT id, name, slug FROM clinics").all();
    }
    const clinicas = lista.map((c) => {
      let whatsapp = "desconhecido";
      try { whatsapp = wa.getStatus(c.id).status || "desconhecido"; } catch { /* sem conexão */ }
      return { nome: c.name, slug: c.slug, whatsapp };
    });
    res.json({ ok: true, versao: process.env.PULSO_COMMIT || "", pacote: JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, hora: new Date().toISOString(), backup, clinicas });
  });

  // Rotas de autenticacao e rotas publicas
  app.use("/api/auth", createAuthRouter(db, { rateLimiter }));
  app.use("/api/public/whatsapp", createWhatsAppWebhookRouter(db, wa));
  app.use("/api/public", createPublicRouter(db));
  app.use("/api/admin", createClinicalRedactor());
  app.use(
    "/api/admin",
    createFilaRouter(db, { requireAuth: createRequireAuth(db), activeClinic: createActiveClinicMiddleware(db), examesDir, ai }),
  );
  app.use("/api/admin/primeiro-acesso", createPrimeiroAcessoRouter(db));
  app.use("/api/admin/whatsapp", createWhatsAppAdminRouter(db, wa, ai, team));
  app.use("/api/admin/lembretes", createRemindersRouter(db, reminders));
  app.use("/api/admin", createAdminRouter(db));
  app.use("/api/admin", createGrowthAdminRouter(db));
  app.use("/api/admin", createGestaoRouter(db));
  app.use("/api/admin/midia", createMidiaRouter(db, { midiaDir }));
  app.use("/api/admin/sus", createSusAdminRouter(db, { susDbPath, packagesDir: datasusDir }));
  app.use("/api/v1", createPublicApiV1Router(db));

  // 404 explicito para qualquer rota /api nao encontrada
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" });
  });

  // Fotos que a clínica sobe (logo, site, equipe): só imagem, servidas sem rodar nada.
  app.use("/midia", createMidiaStatic(midiaDir));

  // Arquivos estaticos de /clinica e favicon
  if (fs.existsSync(CLINICA_ASSETS_DIR)) {
    app.use(
      "/clinica",
      express.static(CLINICA_ASSETS_DIR, {
        maxAge: "7d",
        etag: true,
      }),
    );
  }
  const faviconPath = path.join(PUBLIC_DIR, "favicon.svg");
  if (fs.existsSync(faviconPath)) {
    app.get("/favicon.svg", (_req, res) => {
      res.type("image/svg+xml").sendFile(faviconPath);
    });
  }

  // Build estatico do frontend (/dist) + SPA fallback
  if (fs.existsSync(DIST_DIR)) {
    app.use(
      express.static(DIST_DIR, {
        maxAge: "1h",
        index: false,
      }),
    );
    const indexHtml = path.join(DIST_DIR, "index.html");
    if (fs.existsSync(indexHtml)) {
      // Página pública da clínica: o título e a prévia do link já saem com o nome da clínica
      // (não "ClinicFlow"). O painel (/admin) continua com o nome do sistema.
      // Relê o index.html quando o build muda (sem reiniciar o servidor).
      let htmlCache = { mtime: 0, text: "" };
      const lerHtml = () => {
        const mtime = fs.statSync(indexHtml).mtimeMs;
        if (mtime !== htmlCache.mtime) htmlCache = { mtime, text: fs.readFileSync(indexHtml, "utf8") };
        return htmlCache.text;
      };
      const esc = (t) => String(t || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
      app.get(/^\/(?!api\/).*/, (req, res) => {
        const m = req.path.match(/^\/(?:c\/([^/]+)\/?)?$/);
        if (!m) return res.sendFile(indexHtml);
        const clinic = m[1]
          ? db.prepare("SELECT name, city, state, tagline, specialty, logo_url FROM clinics WHERE slug = ?").get(decodeURIComponent(m[1]))
          : db.prepare("SELECT name, city, state, tagline, specialty, logo_url FROM clinics ORDER BY is_demo DESC, created_at ASC LIMIT 1").get();
        if (!clinic) return res.sendFile(indexHtml);
        const lugar = [clinic.city, clinic.state].filter(Boolean).join("/");
        const titulo = esc(lugar ? `${clinic.name} · ${lugar}` : clinic.name);
        const desc = esc(clinic.tagline || clinic.specialty || `Agende sua consulta na ${clinic.name}.`);
        const html = lerHtml()
          .replace(/<title>[^<]*<\/title>/, `<title>${titulo}</title>\n    <meta property="og:title" content="${titulo}" />\n    <meta property="og:description" content="${desc}" />`)
          .replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${desc}" />`)
          .replace(/<link rel="icon"[^>]*\/>/, (tag) => (/^\/midia\/[\w-]+\/img_[\w-]+\.(png|jpg|webp)$/.test(clinic.logo_url || "") ? `<link rel="icon" href="${esc(clinic.logo_url)}" />` : tag));
        res.set("Cache-Control", "no-cache");
        return res.type("html").send(html);
      });
    }
  } else {
    app.get("/", (_req, res) => {
      res.status(200).type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="pt-BR">
<head><meta charset="utf-8"><title>ClinicFlow API</title></head>
<body style="font-family:system-ui,sans-serif;max-width:600px;margin:48px auto;padding:0 20px;color:#111318;">
  <h1>ClinicFlow · Servidor ativo</h1>
  <p>A API esta rodando na porta 4320. Compile a interface com <code>npm run build</code> ou rode <code>npm run dev</code>.</p>
  <p><a href="/api/health">/api/health</a> · <a href="/api/public/clinic/dra-helena-vilar">/api/public/clinic/dra-helena-vilar</a></p>
</body>
</html>`);
    });
  }

  // Tratamento global de erros
  app.use((err, req, res, _next) => {
    if (err && err.type === "entity.parse.failed") {
      return res.status(400).json({
        error: "JSON invalido no corpo da requisicao.",
        code: "INVALID_JSON",
      });
    }
    const status = Number(err?.status || err?.statusCode) || 500;
    const isProd = process.env.NODE_ENV === "production";
    if (req.path.startsWith("/api/")) {
      return res.status(status).json({
        error: status >= 500 && isProd ? "Erro interno no servidor." : String(err?.message || "Erro interno."),
        code: err?.code || "INTERNAL_ERROR",
      });
    }
    return res.status(status).type("text/plain").send("Erro interno no servidor.");
  });

  return { app, db, wa, ai, team, reminders };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const port = Number(process.env.PORT || 4320);
  const host = process.env.HOST || "127.0.0.1";
  const { app, wa, reminders, db } = createApp();
  app.listen(port, host, () => {
    console.log(`ClinicFlow rodando em http://${host}:${port}`);
    wa.resumeSavedSessions().catch(() => {});
    reminders.start();
    // Backup diário cifrado para o R2: só liga se as variáveis PULSO_BACKUP_* estiverem preenchidas.
    const backup = createBackupService(db, { dataDir: path.dirname(path.resolve(process.env.PULSO_DB_PATH || DEFAULT_DB_PATH)) });
    backup.start();
  });
}
