/**
 * Lembretes e confirmação de consultas pelo WhatsApp (ClinicFlow).
 *
 * - Aviso 1 dia antes (pede confirmação) e 2 horas antes, uma vez por consulta e por tipo.
 * - O paciente responde SIM: a consulta fica confirmada. Responde NÃO: a conversa vai para a equipe
 *   remarcar (a consulta NÃO é cancelada sozinha, para não perder o horário por engano).
 * - Desligado por padrão em cada clínica: a gestão liga em Conexões.
 * - Só envia entre 7h e 21h (horário de Brasília) e tenta de novo se o WhatsApp estiver fora do ar.
 */
import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "./auth.mjs";
import { makeId, normalizePhoneDigits, safeJsonParse } from "./db.mjs";
import { audit } from "./security.mjs";
import { samePhone } from "./whatsapp.mjs";
import { ensureSenhaSchema } from "./senhas.mjs";
import { dispatchWebhookEvent } from "./webhooks.mjs";

const TZ = "America/Sao_Paulo";
const HOUR_MS = 3600_000;
const MAX_ATTEMPTS = 3;
const MAX_PER_PHONE_PER_DAY = 2;

export const REMINDER_DEFAULTS = {
  enabled: false,
  // Modo teste: se preenchido, só estes telefones (separados por vírgula) recebem lembrete.
  onlyPhones: "",
  dayBefore: true,
  twoHours: true,
  askConfirmation: true,
  // Agendamento pelo WhatsApp (marcar, remarcar, cancelar). Desligado por padrão.
  bookingEnabled: false,
  ticketMessage: true,
  ticketText:
    "Olá, {nome}! Sua chegada foi registrada na {clinica}. Sua senha é *{senha}*. Acompanhe o painel, você será chamado(a) em breve.",
  sendFromHour: 7,
  sendToHour: 21,
  dayBeforeText:
    "Olá, {nome}! Passando para lembrar da sua consulta na {clinica}: {data}, às {hora}, com {profissional}.{pedido}",
  twoHoursText: "Olá, {nome}! Sua consulta na {clinica} é hoje, às {hora}. Te esperamos! {endereco}",
  askText: "\n\nResponda *SIM* para confirmar ou *NÃO* se não puder comparecer.",
  // API oficial da Meta: nomes dos modelos aprovados (veja o README). Vazio = texto livre.
  metaTemplateDayBefore: "",
  metaTemplateTwoHours: "",
  metaTemplateLang: "pt_BR",
  confirmedReply: "Consulta confirmada, obrigado! Te esperamos. 💙",
  declinedReply: "Tudo bem! Nossa equipe vai falar com você por aqui para encontrar um novo horário.",
};

const clampHour = (v, fallback) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : fallback;
};
const cleanText = (v, fallback, max = 700) => {
  const s = String(v ?? "").trim().slice(0, max);
  return s || fallback;
};

/** Nome de modelo da Meta: minúsculas, números e sublinhado. Outra coisa vira vazio (usa texto livre). */
const templateName = (v) => (/^[a-z0-9_]{1,200}$/.test(String(v || "").trim()) ? String(v).trim() : "");

export function normalizeReminderSettings(raw = {}) {
  const d = REMINDER_DEFAULTS;
  const from = clampHour(raw.sendFromHour, d.sendFromHour);
  const to = clampHour(raw.sendToHour, d.sendToHour);
  return {
    enabled: Boolean(raw.enabled),
    onlyPhones: String(raw.onlyPhones ?? "").replace(/[^0-9,;\s]/g, "").slice(0, 300),
    dayBefore: raw.dayBefore === undefined ? d.dayBefore : Boolean(raw.dayBefore),
    twoHours: raw.twoHours === undefined ? d.twoHours : Boolean(raw.twoHours),
    askConfirmation: raw.askConfirmation === undefined ? d.askConfirmation : Boolean(raw.askConfirmation),
    bookingEnabled: Boolean(raw.bookingEnabled),
    ticketMessage: raw.ticketMessage === undefined ? d.ticketMessage : Boolean(raw.ticketMessage),
    ticketText: cleanText(raw.ticketText, d.ticketText, 400),
    sendFromHour: from,
    sendToHour: to > from ? to : d.sendToHour,
    dayBeforeText: cleanText(raw.dayBeforeText, d.dayBeforeText),
    twoHoursText: cleanText(raw.twoHoursText, d.twoHoursText),
    askText: cleanText(raw.askText, d.askText, 300),
    metaTemplateDayBefore: templateName(raw.metaTemplateDayBefore),
    metaTemplateTwoHours: templateName(raw.metaTemplateTwoHours),
    metaTemplateLang: /^[a-z]{2}(_[A-Z]{2})?$/.test(String(raw.metaTemplateLang || "")) ? String(raw.metaTemplateLang) : d.metaTemplateLang,
    confirmedReply: cleanText(raw.confirmedReply, d.confirmedReply, 300),
    declinedReply: cleanText(raw.declinedReply, d.declinedReply, 300),
  };
}

/** Texto do paciente sem acento, minúsculo e sem pontuação, para reconhecer "Sim!", "não." etc. */
export function normalizeReply(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const YES = new Set(["sim", "s", "confirmo", "confirmado", "confirmar", "ok", "okay", "pode ser", "estarei la", "estarei ai", "claro", "com certeza", "1"]);
const NO = new Set(["nao", "n", "cancelar", "cancela", "cancelado", "nao posso", "nao vou", "nao vou poder", "nao consigo", "remarcar", "reagendar", "2"]);

/** "yes" | "no" | null. Só aceita resposta curta: frase longa vai para uma pessoa ou para a IA. */
export function classifyReply(text) {
  const t = normalizeReply(text);
  if (!t || t.length > 40) return null;
  if (YES.has(t)) return "yes";
  if (NO.has(t)) return "no";
  const first = t.split(" ")[0];
  if (t.split(" ").length <= 3) {
    if (first === "sim" || first === "confirmo") return "yes";
    if (first === "nao") return "no";
  }
  return null;
}

/** Consultas ficam no banco como horário de Brasília sem fuso ("AAAA-MM-DDTHH:mm:ss"). */
export function appointmentTime(startsAt) {
  const s = String(startsAt || "").trim();
  if (!s) return NaN;
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.length === 16 ? `${s}:00` : s}-03:00`);
}

function hourInSaoPaulo(ms) {
  return Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hour12: false }).format(new Date(ms)),
  ) % 24;
}

function formatDate(ms) {
  const f = new Intl.DateTimeFormat("pt-BR", { timeZone: TZ, weekday: "long", day: "2-digit", month: "2-digit" }).format(
    new Date(ms),
  );
  return f.replace(/^./, (c) => c.toUpperCase());
}

function formatTime(ms) {
  const [h, m] = new Intl.DateTimeFormat("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false })
    .format(new Date(ms))
    .split(":");
  return m === "00" ? `${Number(h)}h` : `${Number(h)}h${m}`;
}

export function fillTemplate(text, vars) {
  return String(text).replace(/\{(\w+)\}/g, (_m, k) => (vars[k] === undefined ? "" : String(vars[k])));
}

export function createRemindersService(db, wa, { log = console, isBookingActive = null } = {}) {
  ensureSenhaSchema(db); // o aviso de senha depende das colunas e do gatilho da senha
  db.exec(`
    CREATE TABLE IF NOT EXISTS clinic_reminders (
      clinic_id TEXT PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
      settings_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS appointment_reminders (
      id TEXT PRIMARY KEY,
      clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      awaiting_reply INTEGER NOT NULL DEFAULT 0,
      error TEXT DEFAULT NULL,
      sent_at TEXT DEFAULT NULL,
      reply TEXT DEFAULT NULL,
      replied_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (appointment_id, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_appt_reminders_wait ON appointment_reminders(clinic_id, awaiting_reply, sent_at);
  `);

  function getSettings(clinicId) {
    const row = db.prepare("SELECT settings_json FROM clinic_reminders WHERE clinic_id = ?").get(clinicId);
    return normalizeReminderSettings(safeJsonParse(row?.settings_json, {}));
  }

  function saveSettings(clinicId, input = {}) {
    const next = normalizeReminderSettings({ ...getSettings(clinicId), ...input });
    db.prepare(`
      INSERT INTO clinic_reminders (clinic_id, settings_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(clinic_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at
    `).run(clinicId, JSON.stringify(next), new Date().toISOString());
    return next;
  }

  function candidates(clinicId, nowMs) {
    // Janela larga no SQL (2 dias); a regra fina fica em JS, onde o fuso é explícito.
    const rows = db
      .prepare(`
        SELECT a.*, p.name AS patient_name, p.phone AS patient_phone,
               pr.name AS professional_name, c.name AS clinic_name, c.address AS clinic_address
        FROM appointments a
        JOIN patients p ON p.id = a.patient_id AND p.clinic_id = a.clinic_id
        JOIN professionals pr ON pr.id = a.professional_id
        JOIN clinics c ON c.id = a.clinic_id
        WHERE a.clinic_id = ?
          AND a.kind IN ('consultation', 'fit_in', 'return')
          AND a.status IN ('scheduled', 'confirmed')
          AND a.starts_at >= ? AND a.starts_at <= ?
      `)
      .all(
        clinicId,
        // starts_at é horário de Brasília (UTC-3): desloca 3h para comparar como texto.
        new Date(nowMs - 6 * HOUR_MS).toISOString().slice(0, 19),
        new Date(nowMs + 3 * 24 * HOUR_MS - 3 * HOUR_MS).toISOString().slice(0, 19),
      );
    return rows;
  }

  /** Pacientes que chegaram hoje e já têm senha (para avisar a senha pelo WhatsApp). */
  function arrivals(clinicId, nowMs) {
    return db
      .prepare(`
        SELECT a.*, p.name AS patient_name, p.phone AS patient_phone,
               pr.name AS professional_name, c.name AS clinic_name, c.address AS clinic_address
        FROM appointments a
        JOIN patients p ON p.id = a.patient_id AND p.clinic_id = a.clinic_id
        JOIN professionals pr ON pr.id = a.professional_id
        JOIN clinics c ON c.id = a.clinic_id
        WHERE a.clinic_id = ? AND a.ticket IS NOT NULL AND a.checked_in_at >= ?
          AND a.status IN ('waiting', 'called')
          AND NOT EXISTS (SELECT 1 FROM appointment_reminders r WHERE r.appointment_id = a.id AND r.kind = 'senha')
      `)
      .all(clinicId, new Date(nowMs - 3 * HOUR_MS).toISOString());
  }

  function dueKind(row, settings, nowMs) {
    const start = appointmentTime(row.starts_at);
    if (!Number.isFinite(start)) return null;
    const diff = start - nowMs;
    const createdMs = Date.parse(row.created_at);
    const age = Number.isFinite(createdMs) ? nowMs - createdMs : Infinity;
    if (settings.twoHours && diff <= 2 * HOUR_MS && diff > 20 * 60_000 && age > 30 * 60_000) return "h2";
    if (settings.dayBefore && diff <= 24 * HOUR_MS && diff > 3 * HOUR_MS && age > 2 * HOUR_MS) return "d1";
    return null;
  }

  function claim(clinicId, appointmentId, kind) {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT OR IGNORE INTO appointment_reminders (id, clinic_id, appointment_id, kind, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(makeId("rem"), clinicId, appointmentId, kind, now);
    return db.prepare("SELECT * FROM appointment_reminders WHERE appointment_id = ? AND kind = ?").get(appointmentId, kind);
  }

  async function sendOne(settings, row, kind) {
    // Modo teste: só envia para os telefones listados (compara os últimos 10 dígitos).
    const only = String(settings.onlyPhones || "").split(/[,;\s]+/).map((x) => x.replace(/\D/g, "").slice(-10)).filter((x) => x.length >= 8);
    // Clínica de exemplo (dados de demonstração): nunca manda lembrete, a não ser no modo teste.
    if (!only.length) {
      let exemplo = 0;
      try { exemplo = db.prepare("SELECT exemplo FROM clinics WHERE id = ?").get(row.clinic_id)?.exemplo || 0; } catch { /* coluna ainda não existe */ }
      if (exemplo) return false;
    }
    if (only.length && !only.includes(String(row.patient_phone || "").replace(/\D/g, "").slice(-10))) return false;
    const rem = claim(row.clinic_id, row.id, kind);
    if (rem.status === "sent" || rem.attempts >= MAX_ATTEMPTS) return false;
    // O agendamento do site é aberto ao público: limita o que um mesmo telefone pode receber por dia.
    const since = new Date(Date.now() - 24 * HOUR_MS).toISOString();
    const recentToPhone = db
      .prepare(`
        SELECT COUNT(*) AS n FROM appointment_reminders r
        JOIN appointments a ON a.id = r.appointment_id
        JOIN patients p ON p.id = a.patient_id
        WHERE r.clinic_id = ? AND r.status = 'sent' AND r.sent_at >= ? AND p.phone = ?
      `)
      .get(row.clinic_id, since, row.patient_phone);
    if (kind !== "senha" && Number(recentToPhone?.n || 0) >= MAX_PER_PHONE_PER_DAY) return false;
    // Na API oficial, o aviso de senha precisaria de modelo aprovado; por ora só sai por QR Code/gateways.
    if (kind === "senha" && wa.getProvider?.(row.clinic_id) === "meta") return false;
    const start = appointmentTime(row.starts_at);
    const asks = settings.askConfirmation && row.status === "scheduled";
    const vars = {
      nome: String(row.patient_name || "").trim().split(/\s+/)[0] || "tudo bem",
      clinica: row.clinic_name,
      data: formatDate(start),
      hora: formatTime(start),
      profissional: row.professional_name,
      endereco: row.clinic_address ? `Endereço: ${row.clinic_address}.` : "",
      pedido: asks && kind === "d1" ? settings.askText : "",
      senha: row.ticket || "",
    };
    const text = fillTemplate(kind === "senha" ? settings.ticketText : kind === "d1" ? settings.dayBeforeText : settings.twoHoursText, vars).trim();
    const contact = wa.upsertContact(row.clinic_id, { phone: normalizePhoneDigits(row.patient_phone), name: row.patient_name });
    // Na API oficial, o aviso sai por modelo aprovado (vale fora da janela de 24h). Ordem das variáveis:
    // 1 dia antes: nome, clínica, data, hora, profissional. 2 horas antes: nome, clínica, hora, endereço.
    const templateNameForKind = kind === "d1" ? settings.metaTemplateDayBefore : settings.metaTemplateTwoHours;
    const template =
      wa.getProvider?.(row.clinic_id) === "meta" && templateNameForKind
        ? {
            name: templateNameForKind,
            language: settings.metaTemplateLang,
            params:
              kind === "d1"
                ? [vars.nome, vars.clinica, vars.data, vars.hora, vars.profissional]
                : [vars.nome, vars.clinica, vars.hora, row.clinic_address || row.clinic_name],
          }
        : null;
    let msg;
    try {
      msg = await wa.sendText(row.clinic_id, contact.id, text, {
        author: "Lembrete",
        meta: { reminder: kind, appointmentId: row.id, ...(template ? { template: template.name } : {}) },
        silentHuman: true,
        template,
      });
    } catch (err) {
      // Erro inesperado também conta como tentativa: sem isso, repetiria todo minuto para sempre.
      msg = { status: "failed", error: String(err?.message || err).slice(0, 300) };
    }
    const ok = msg.status === "sent";
    db.prepare(`
      UPDATE appointment_reminders
      SET attempts = attempts + 1, status = ?, error = ?, sent_at = ?, awaiting_reply = ?
      WHERE id = ?
    `).run(ok ? "sent" : "failed", ok ? null : msg.error || "Não enviada.", ok ? new Date().toISOString() : null, ok && asks ? 1 : 0, rem.id);
    return ok;
  }

  /** Roda a cada minuto: manda o que está na hora, em todas as clínicas com lembretes ligados. */
  let ticking = false;
  async function tick(nowMs = Date.now()) {
    // Sem isto, um ciclo lento (muitos envios com pausa "digitando") se sobrepõe ao seguinte e manda em dobro.
    if (ticking) return 0;
    ticking = true;
    try {
      return await tickOnce(nowMs);
    } finally {
      ticking = false;
    }
  }

  async function tickOnce(nowMs) {
    const clinics = db.prepare("SELECT clinic_id FROM clinic_reminders").all();
    let sent = 0;
    for (const { clinic_id: clinicId } of clinics) {
      const settings = getSettings(clinicId);
      if (!settings.enabled) continue;
      const hour = hourInSaoPaulo(nowMs);
      if (hour < settings.sendFromHour || hour >= settings.sendToHour) continue;
      for (const row of candidates(clinicId, nowMs)) {
        const kind = dueKind(row, settings, nowMs);
        if (!kind) continue;
        try {
          if (await sendOne(settings, row, kind)) sent += 1;
        } catch (err) {
          log.error?.("[lembretes] falha:", err?.message || err);
        }
      }
      if (settings.ticketMessage) {
        for (const row of arrivals(clinicId, nowMs)) {
          try {
            if (await sendOne(settings, row, "senha")) sent += 1;
          } catch (err) {
            log.error?.("[lembretes] senha:", err?.message || err);
          }
        }
      }
    }
    return sent;
  }

  /** Pendência de resposta mais recente deste paciente (últimas 36h, consulta ainda por vir). */
  function pendingFor(clinicId, contact) {
    const rows = db
      .prepare(`
        SELECT r.id AS reminder_id, a.*, p.name AS patient_name, p.phone AS patient_phone
        FROM appointment_reminders r
        JOIN appointments a ON a.id = r.appointment_id
        JOIN patients p ON p.id = a.patient_id
        WHERE r.clinic_id = ? AND r.awaiting_reply = 1 AND r.sent_at >= ?
          AND a.status IN ('scheduled', 'confirmed')
        ORDER BY r.sent_at DESC
      `)
      .all(clinicId, new Date(Date.now() - 36 * HOUR_MS).toISOString());
    const mine = rows.filter(
      (r) => samePhone(r.patient_phone, contact.phone) && appointmentTime(r.starts_at) > Date.now() - HOUR_MS,
    );
    return mine[0] || null;
  }

  /**
   * Hook de mensagem recebida. A parte que muda o banco roda ANTES de qualquer await, para a IA
   * (que escuta o mesmo evento) já encontrar a conversa em pausa e não responder em cima.
   */
  function onInbound({ clinicId, contactId, text, mediaOnly }) {
    if (mediaOnly) return;
    if (isBookingActive?.(contactId)) return; // o SIM/NÃO é da conversa de agendamento
    const settings = getSettings(clinicId);
    if (!settings.enabled) return;
    const answer = classifyReply(text);
    if (!answer) return;
    const contact = db.prepare("SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?").get(contactId, clinicId);
    if (!contact) return;
    const pending = pendingFor(clinicId, contact);
    if (!pending) return;

    const now = new Date().toISOString();
    db.prepare("UPDATE wa_contacts SET ai_paused_until = ? WHERE id = ?").run(new Date(Date.now() + 2 * 60_000).toISOString(), contactId);
    db.prepare("UPDATE appointment_reminders SET awaiting_reply = 0, reply = ?, replied_at = ? WHERE id = ?").run(
      answer,
      now,
      pending.reminder_id,
    );

    if (answer === "yes") {
      db.prepare(`
        UPDATE appointments SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, ?), updated_at = ? WHERE id = ? AND clinic_id = ?
      `).run(now, now, pending.id, clinicId);
      dispatchWebhookEvent(db, clinicId, "appointment.confirmed", {
        appointment_id: pending.id,
        patient_name: pending.patient_name,
        starts_at: pending.starts_at,
        confirmed_at: now,
        via: "whatsapp",
      }).catch(() => {});
    } else {
      const note = `[${now.slice(0, 16)}] Paciente respondeu NÃO ao lembrete de WhatsApp. Remarcar ou liberar o horário.`;
      db.prepare("UPDATE appointments SET notes = ?, updated_at = ? WHERE id = ? AND clinic_id = ?").run(
        pending.notes ? `${pending.notes}\n${note}` : note,
        now,
        pending.id,
        clinicId,
      );
      db.prepare("UPDATE wa_contacts SET needs_human = 1 WHERE id = ?").run(contactId);
      dispatchWebhookEvent(db, clinicId, "appointment.declined", {
        appointment_id: pending.id,
        patient_name: pending.patient_name,
        starts_at: pending.starts_at,
        via: "whatsapp",
      }).catch(() => {});
    }

    const reply = answer === "yes" ? settings.confirmedReply : settings.declinedReply;
    wa.sendText(clinicId, contactId, reply, { author: "Lembrete", silentHuman: true }).catch((err) =>
      log.error?.("[lembretes] resposta:", err?.message || err),
    );
  }

  wa.setHooks({ onInbound });

  let timer = null;
  function start(intervalMs = 60_000) {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err) => log.error?.("[lembretes] tick:", err?.message || err));
    }, intervalMs);
    timer.unref?.();
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function recent(clinicId, limit = 30) {
    return db
      .prepare(`
        SELECT r.kind, r.status, r.attempts, r.error, r.sent_at, r.reply, r.replied_at,
               a.starts_at, p.name AS patient_name
        FROM appointment_reminders r
        JOIN appointments a ON a.id = r.appointment_id
        LEFT JOIN patients p ON p.id = a.patient_id
        WHERE r.clinic_id = ?
        ORDER BY r.created_at DESC LIMIT ?
      `)
      .all(clinicId, limit);
  }

  return { getSettings, saveSettings, tick, start, stop, recent, onInbound };
}

export function createRemindersRouter(db, reminders) {
  const router = express.Router();
  router.use(createRequireAuth(db));
  router.use(createActiveClinicMiddleware(db));

  const requireManager = (req, res) => {
    if (!req.verComo && req.clinicAccesses?.has("gestao")) return true;
    res.status(403).json({ error: "Só a gestão da clínica pode mudar os lembretes.", code: "FORBIDDEN" });
    return false;
  };

  router.get("/", (req, res) => {
    if (!requireManager(req, res)) return;
    const recent = reminders.recent(req.clinic.id).map((r) => ({
      kind: r.kind,
      status: r.status,
      error: r.error || null,
      sentAt: r.sent_at || null,
      reply: r.reply || null,
      startsAt: r.starts_at,
      patientName: r.patient_name || "",
    }));
    res.json({ settings: reminders.getSettings(req.clinic.id), recent });
  });

  router.put("/", (req, res) => {
    if (!requireManager(req, res)) return;
    const settings = reminders.saveSettings(req.clinic.id, req.body || {});
    audit(db, req, "reminders.settings_saved", { meta: { enabled: settings.enabled } });
    res.json({ settings });
  });

  return router;
}
