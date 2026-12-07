/**
 * Agendamento pelo WhatsApp: o paciente marca, remarca e cancela conversando.
 *
 * Como funciona (modo híbrido):
 *  - A IA (ou uma palavra como "quero marcar") só reconhece a intenção.
 *  - A partir daí quem conduz é o sistema, por menus numerados com horários REAIS da agenda.
 *  - Nada é marcado, trocado ou cancelado sem o paciente responder SIM ao resumo.
 *  - Mudança em cima da hora (menos de 2h), falta de horário ou confusão: passa para a equipe.
 *  - Serviço que exige sinal (Pix) não é marcado aqui: o paciente recebe o link do site.
 *
 * Desligado por padrão; a gestão liga em Configurações > Lembretes.
 */
import crypto from "node:crypto";
import { makeId, normalizePhoneDigits } from "./db.mjs";
import { dispatchWebhookEvent } from "./webhooks.mjs";

const SESSION_MINUTES = 30;
const MIN_NOTICE_MS = 2 * 3600_000;
const MAX_INVALID = 3;
const TZ = "America/Sao_Paulo";

/** Lê a chave `bookingEnabled` direto das configurações de Lembretes (desligado por padrão). */
export function bookingEnabled(db, clinicId) {
  try {
    const row = db.prepare("SELECT settings_json FROM clinic_reminders WHERE clinic_id = ?").get(clinicId);
    return Boolean(JSON.parse(row?.settings_json || "{}").bookingEnabled);
  } catch {
    return false;
  }
}

const norm = (t) =>
  String(t || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** "marcar" | "remarcar" | "cancelar" | null. Só texto curto: reclamação longa vai para uma pessoa. */
export function detectIntent(text) {
  const t = norm(text);
  if (!t || t.length > 120) return null;
  if (/\b(remarcar|reagendar|trocar (o |a )?(horario|consulta|dia)|mudar (o |a )?(horario|consulta|dia))\b/.test(t)) return "remarcar";
  if (/\bdesmarcar\b/.test(t) || /\bcancel\w* (a |o |minha |meu |nossa )?(consulta|agendamento|horario|atendimento)\b/.test(t)) return "cancelar";
  if (/\b(marcar|agendar|agendamento)\b/.test(t) || /\bquero (uma |um )?(consulta|horario|atendimento)\b/.test(t)) return "marcar";
  return null;
}

const monthDay = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const hhmm = (iso) => iso.slice(11, 16);
function weekday(dateStr) {
  const d = new Date(`${dateStr}T12:00:00-03:00`);
  const w = new Intl.DateTimeFormat("pt-BR", { timeZone: TZ, weekday: "long" }).format(d);
  return w.replace(/^./, (c) => c.toUpperCase());
}
const startMs = (iso) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}-03:00`);

export function createWhatsAppBookingService(db, wa, { isEnabled = (id) => bookingEnabled(db, id), computeSlots, slotFree, publicLink, log = console } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wa_booking_sessions (
      contact_id TEXT PRIMARY KEY,
      clinic_id TEXT NOT NULL,
      intent TEXT NOT NULL,
      step TEXT NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      invalid INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);

  const now = () => new Date().toISOString();
  const clinicOf = (id) => db.prepare("SELECT * FROM clinics WHERE id = ?").get(id);

  function getSession(contactId) {
    const s = db.prepare("SELECT * FROM wa_booking_sessions WHERE contact_id = ?").get(contactId);
    if (!s) return null;
    if (Date.now() - Date.parse(s.updated_at) > SESSION_MINUTES * 60_000) {
      db.prepare("DELETE FROM wa_booking_sessions WHERE contact_id = ?").run(contactId);
      return null;
    }
    return { ...s, data: JSON.parse(s.data_json || "{}") };
  }
  function save(contactId, patch) {
    const s = db.prepare("SELECT * FROM wa_booking_sessions WHERE contact_id = ?").get(contactId);
    if (!s) return;
    const data = { ...JSON.parse(s.data_json || "{}"), ...(patch.data || {}) };
    db.prepare("UPDATE wa_booking_sessions SET step = ?, data_json = ?, invalid = ?, updated_at = ? WHERE contact_id = ?").run(
      patch.step || s.step,
      JSON.stringify(data),
      patch.invalid ?? 0,
      now(),
      contactId,
    );
  }
  function endSession(contactId, { releaseAi = true } = {}) {
    db.prepare("DELETE FROM wa_booking_sessions WHERE contact_id = ?").run(contactId);
    if (releaseAi) db.prepare("UPDATE wa_contacts SET ai_paused_until = NULL WHERE id = ?").run(contactId);
  }
  function pauseAi(contactId) {
    db.prepare("UPDATE wa_contacts SET ai_paused_until = ? WHERE id = ?").run(new Date(Date.now() + 3 * 60_000).toISOString(), contactId);
  }
  async function say(clinicId, contactId, text) {
    try {
      await wa.sendText(clinicId, contactId, text, { author: "Agendamento", silentHuman: true });
    } catch (err) {
      log.error?.("[agendamento] envio:", err?.message || err);
    }
  }
  /** Passa para a equipe: encerra o fluxo e marca a conversa como "precisa de atendente". */
  async function toTeam(clinicId, contactId, text) {
    db.prepare("DELETE FROM wa_booking_sessions WHERE contact_id = ?").run(contactId);
    db.prepare("UPDATE wa_contacts SET needs_human = 1, ai_paused_until = ? WHERE id = ?").run(
      new Date(Date.now() + 30 * 60_000).toISOString(),
      contactId,
    );
    await say(clinicId, contactId, text);
  }

  const patientsOf = (clinicId, contact) => {
    const phone = normalizePhoneDigits(contact.phone);
    return db
      .prepare("SELECT * FROM patients WHERE clinic_id = ?")
      .all(clinicId)
      .filter((p) => phone && normalizePhoneDigits(p.phone) === phone);
  };

  function futureAppointments(clinicId, patients) {
    if (!patients.length) return [];
    const ids = patients.map((p) => p.id);
    return db
      .prepare(
        `SELECT a.*, pr.name AS professional_name FROM appointments a JOIN professionals pr ON pr.id = a.professional_id
         WHERE a.clinic_id = ? AND a.patient_id IN (${ids.map(() => "?").join(",")})
           AND a.status IN ('scheduled', 'confirmed') AND a.kind IN ('consultation', 'fit_in', 'return')
         ORDER BY a.starts_at ASC`,
      )
      .all(clinicId, ...ids)
      .filter((a) => startMs(a.starts_at) > Date.now());
  }

  // ---------------------------------------------------------------------------
  // Início

  /** Começa o fluxo. A linha da sessão nasce ANTES de qualquer espera, para outros ouvintes (lembretes, IA) a verem. */
  function start(clinicId, contactId, intent) {
    if (!isEnabled(clinicId)) return false;
    if (!["marcar", "remarcar", "cancelar"].includes(intent)) return false;
    db.prepare(
      "INSERT OR REPLACE INTO wa_booking_sessions (contact_id, clinic_id, intent, step, data_json, invalid, updated_at) VALUES (?, ?, ?, 'init', '{}', 0, ?)",
    ).run(contactId, clinicId, intent, now());
    pauseAi(contactId);
    run(clinicId, contactId, null).catch((err) => log.error?.("[agendamento]", err?.message || err));
    return true;
  }

  function hasActiveSession(contactId) {
    return Boolean(getSession(contactId));
  }

  /** Ouvinte de mensagem recebida. */
  function onInbound({ clinicId, contactId, text, mediaOnly }) {
    if (mediaOnly || !isEnabled(clinicId)) return;
    const session = getSession(contactId);
    if (session) {
      pauseAi(contactId);
      run(clinicId, contactId, String(text || "")).catch((err) => log.error?.("[agendamento]", err?.message || err));
      return;
    }
    const intent = detectIntent(text);
    if (intent) start(clinicId, contactId, intent);
  }

  // ---------------------------------------------------------------------------
  // Condução

  const asNumber = (text) => {
    const m = norm(text).match(/^(?:opcao |numero )?(\d{1,2})$/);
    return m ? Number(m[1]) : null;
  };
  const isYes = (text) => /^(sim|s|confirmo|confirmar|ok|pode|isso)$/.test(norm(text));
  const isNo = (text) => /^(nao|n|negativo)$/.test(norm(text));
  const isExit = (text) => /^(0|sair|voltar|menu|parar|desistir)$/.test(norm(text));

  async function run(clinicId, contactId, text) {
    const s = getSession(contactId);
    if (!s) return;
    const contact = db.prepare("SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?").get(contactId, clinicId);
    const clinic = clinicOf(clinicId);
    if (!contact || !clinic) return endSession(contactId);

    if (text !== null && isExit(text)) {
      endSession(contactId);
      return say(clinicId, contactId, "Tudo bem! Se precisar, é só me chamar. 😊");
    }

    const bad = async (msg) => {
      if (s.invalid + 1 >= MAX_INVALID) {
        return toTeam(clinicId, contactId, "Não consegui entender. Vou chamar alguém da equipe para te ajudar. 💙");
      }
      save(contactId, { invalid: s.invalid + 1 });
      return say(clinicId, contactId, msg);
    };

    const ctx = { s, contact, clinic, clinicId, contactId, text, bad };
    switch (s.step) {
      case "init":
        return stepInit(ctx);
      case "nome":
        return stepNome(ctx);
      case "servico":
        return stepServico(ctx);
      case "escolher":
        return stepEscolher(ctx);
      case "dia":
        return stepDia(ctx);
      case "hora":
        return stepHora(ctx);
      case "confirmar":
        return stepConfirmar(ctx);
      default:
        return endSession(contactId);
    }
  }

  async function stepInit({ s, contact, clinic, clinicId, contactId }) {
    const patients = patientsOf(clinicId, contact);
    if (s.intent === "marcar") {
      if (!patients.length) {
        save(contactId, { step: "nome" });
        return say(clinicId, contactId, "Claro! Vou te ajudar a marcar. Primeiro, qual é o seu nome completo?");
      }
      save(contactId, { data: { patientId: patients[0].id } });
      return askServico({ s, contact, clinic, clinicId, contactId });
    }
    // remarcar / cancelar: precisa de uma consulta futura neste telefone.
    const list = futureAppointments(clinicId, patients);
    if (!list.length) {
      endSession(contactId);
      return say(clinicId, contactId, "Não encontrei consulta marcada para este número. Se quiser marcar uma, é só dizer *quero marcar*. 😊");
    }
    const first = list.slice(0, 5);
    save(contactId, { step: "escolher", data: { choices: first.map((a) => a.id) } });
    const lines = first.map((a, i) => `${i + 1}) ${a.title || "Consulta"} — ${weekday(a.starts_at.slice(0, 10))}, ${monthDay(a.starts_at)} às ${hhmm(a.starts_at)}`);
    return say(clinicId, contactId, `Qual consulta você quer ${s.intent === "remarcar" ? "remarcar" : "cancelar"}?\n\n${lines.join("\n")}\n\nResponda com o número, ou 0 para sair.`);
  }

  async function stepNome({ contactId, clinicId, text, bad, s, contact, clinic }) {
    const name = String(text || "").trim().replace(/\s+/g, " ");
    if (name.length < 5 || !/\s/.test(name) || /\d/.test(name)) return bad("Preciso do nome e sobrenome. Pode me dizer de novo?");
    save(contactId, { data: { name: name.slice(0, 80) } });
    return askServico({ s, contact, clinic, clinicId, contactId });
  }

  async function askServico({ clinic, clinicId, contactId }) {
    const services = db.prepare("SELECT * FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order ASC LIMIT 8").all(clinicId);
    if (!services.length) return toTeam(clinicId, contactId, "Vou chamar alguém da equipe para te ajudar a marcar. 💙");
    if (services.length === 1) return pickService({ clinic, clinicId, contactId }, services[0]);
    save(contactId, { step: "servico", data: { serviceIds: services.map((x) => x.id) } });
    const lines = services.map((x, i) => `${i + 1}) ${x.name}`);
    return say(clinicId, contactId, `Qual atendimento você quer?\n\n${lines.join("\n")}\n\nResponda com o número, ou 0 para sair.`);
  }

  async function stepServico({ s, text, bad, clinic, clinicId, contactId }) {
    const n = asNumber(text);
    const id = n ? s.data.serviceIds?.[n - 1] : null;
    if (!id) return bad("Responda só com o número de uma das opções, por favor.");
    const service = db.prepare("SELECT * FROM services WHERE id = ? AND clinic_id = ?").get(id, clinicId);
    return pickService({ clinic, clinicId, contactId }, service);
  }

  async function pickService({ clinic, clinicId, contactId }, service) {
    if (clinic.deposit_required && Number(service.deposit_cents) > 0) {
      endSession(contactId);
      const link = publicLink?.(clinic);
      return say(clinicId, contactId, `Esse atendimento tem sinal de reserva, então a marcação é feita pelo nosso site${link ? `:\n${link}` : "."}\nQualquer dúvida, é só chamar! 💙`);
    }
    save(contactId, { data: { serviceId: service.id, durationMin: service.duration_min } });
    return askDia({ clinic, clinicId, contactId });
  }

  async function stepEscolher({ s, text, bad, clinic, clinicId, contactId }) {
    const n = asNumber(text);
    const id = n ? s.data.choices?.[n - 1] : null;
    if (!id) return bad("Responda só com o número de uma das opções, por favor.");
    const appt = db.prepare("SELECT a.*, pr.name AS professional_name FROM appointments a JOIN professionals pr ON pr.id = a.professional_id WHERE a.id = ? AND a.clinic_id = ?").get(id, clinicId);
    if (!appt) return toTeam(clinicId, contactId, "Não consegui abrir essa consulta. Vou chamar a equipe. 💙");
    if (startMs(appt.starts_at) - Date.now() < MIN_NOTICE_MS) {
      return toTeam(clinicId, contactId, "Como a consulta é daqui a pouco, nossa equipe vai te ajudar com isso agora. 💙");
    }
    save(contactId, { data: { apptId: appt.id, serviceId: appt.service_id, durationMin: appt.duration_min || 45, professionalId: appt.professional_id } });
    if (s.intent === "cancelar") {
      save(contactId, { step: "confirmar", data: { kind: "cancelar" } });
      return say(clinicId, contactId, `Confirma o cancelamento de *${appt.title || "Consulta"}* em ${weekday(appt.starts_at.slice(0, 10))}, ${monthDay(appt.starts_at)} às ${hhmm(appt.starts_at)}?\n\nResponda *SIM* para cancelar ou *NÃO* para manter.`);
    }
    return askDia({ clinic, clinicId, contactId });
  }

  async function askDia({ clinic, clinicId, contactId }) {
    const s = getSession(contactId);
    const d = s.data;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
    const found = computeSlots(db, clinic, { date: today, days: 7, durationMin: d.durationMin || 45, professionalId: s.intent === "remarcar" ? d.professionalId : null });
    const byDay = new Map();
    for (const sl of found.slots || []) {
      if (!byDay.has(sl.date)) byDay.set(sl.date, []);
      byDay.get(sl.date).push(sl);
    }
    const days = [...byDay.keys()].sort().slice(0, 5);
    if (!days.length) return toTeam(clinicId, contactId, "Não encontrei horários livres nos próximos dias. Vou chamar alguém da equipe para te ajudar. 💙");
    save(contactId, { step: "dia", data: { days } });
    const lines = days.map((day, i) => `${i + 1}) ${weekday(day)}, ${monthDay(day)} (${byDay.get(day).length} horários)`);
    return say(clinicId, contactId, `Qual dia fica melhor?\n\n${lines.join("\n")}\n\nResponda com o número, ou 0 para sair.`);
  }

  async function stepDia({ s, text, bad, clinic, clinicId, contactId }) {
    const n = asNumber(text);
    const day = n ? s.data.days?.[n - 1] : null;
    if (!day) return bad("Responda só com o número de uma das opções, por favor.");
    return askHora({ clinic, clinicId, contactId }, day);
  }

  async function askHora({ clinic, clinicId, contactId }, day) {
    const s = getSession(contactId);
    const d = s.data;
    const found = computeSlots(db, clinic, { date: day, days: 1, durationMin: d.durationMin || 45, professionalId: s.intent === "remarcar" ? d.professionalId : null });
    let slots = (found.slots || []).filter((x) => x.date === day);
    if (!slots.length) return askDia({ clinic, clinicId, contactId });
    if (slots.length > 12) {
      const step = Math.ceil(slots.length / 12);
      slots = slots.filter((_, i) => i % step === 0).slice(0, 12);
    }
    save(contactId, { step: "hora", data: { day, options: slots.map((x) => ({ startsAt: x.startsAt, professionalIds: x.professionalIds, professionalName: x.professionals?.[0]?.name || "" })) } });
    const lines = slots.map((x, i) => `${i + 1}) ${x.time}`);
    return say(clinicId, contactId, `Horários livres em ${weekday(day)}, ${monthDay(day)}:\n\n${lines.join("\n")}\n\nResponda com o número, ou 0 para sair.`);
  }

  async function stepHora({ s, text, bad, clinicId, contactId }) {
    const n = asNumber(text);
    const opt = n ? s.data.options?.[n - 1] : null;
    if (!opt) return bad("Responda só com o número de uma das opções, por favor.");
    const service = db.prepare("SELECT name FROM services WHERE id = ?").get(s.data.serviceId);
    save(contactId, { step: "confirmar", data: { kind: s.intent, startsAt: opt.startsAt, professionalId: opt.professionalIds?.[0], professionalName: opt.professionalName } });
    const verbo = s.intent === "remarcar" ? "Vou remarcar" : "Vou marcar";
    return say(clinicId, contactId, `${verbo} *${service?.name || "sua consulta"}* com ${opt.professionalName || "a equipe"}, ${weekday(opt.startsAt.slice(0, 10))}, ${monthDay(opt.startsAt)} às ${hhmm(opt.startsAt)}.\n\nResponda *SIM* para confirmar ou *NÃO* para escolher outro horário.`);
  }

  async function stepConfirmar({ s, text, bad, clinic, clinicId, contactId, contact }) {
    if (isNo(text)) {
      if (s.data.kind === "cancelar") {
        endSession(contactId);
        return say(clinicId, contactId, "Combinado, a consulta continua marcada. 😊");
      }
      return askDia({ clinic, clinicId, contactId });
    }
    if (!isYes(text)) return bad("Responda *SIM* para confirmar ou *NÃO*.");
    if (s.data.kind === "cancelar") return doCancel({ s, clinic, clinicId, contactId });
    if (s.data.kind === "remarcar") return doReschedule({ s, clinic, clinicId, contactId });
    return doBook({ s, clinic, clinicId, contactId, contact });
  }

  // ---------------------------------------------------------------------------
  // Ações no banco

  function pickProfessional(clinic, s, { excludeAppointmentId = null } = {}) {
    const d = s.data;
    const ids = [d.professionalId, ...(s.data.options?.find((o) => o.startsAt === d.startsAt)?.professionalIds || [])].filter(Boolean);
    for (const id of [...new Set(ids)]) {
      const prof = db.prepare("SELECT * FROM professionals WHERE id = ? AND clinic_id = ? AND active = 1").get(id, clinic.id);
      if (!prof) continue;
      const check = slotFree(db, clinic, prof, d.startsAt, d.durationMin || 45, { excludeAppointmentId });
      if (check.ok) return { prof, check };
    }
    return null;
  }

  async function slotTaken(clinic, clinicId, contactId) {
    const s = getSession(contactId);
    await say(clinicId, contactId, "Esse horário acabou de ser ocupado. Vou te mostrar os que ainda estão livres.");
    return askHora({ clinic, clinicId, contactId }, s.data.day);
  }

  async function doBook({ s, clinic, clinicId, contactId, contact }) {
    const d = s.data;
    const service = db.prepare("SELECT * FROM services WHERE id = ? AND clinic_id = ?").get(d.serviceId, clinicId);
    if (!service) return toTeam(clinicId, contactId, "Vou chamar alguém da equipe para concluir. 💙");
    const nowIso = now();
    const apptId = makeId("apt");
    let result = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const picked = pickProfessional(clinic, s);
      if (!picked) {
        db.exec("ROLLBACK");
        return slotTaken(clinic, clinicId, contactId);
      }
      let patientId = d.patientId || null;
      if (!patientId) {
        patientId = makeId("pat");
        db.prepare(`
          INSERT INTO patients (id, clinic_id, name, phone, email, cpf, birth_date, stage, estimated_value_cents, source, utm_source, utm_campaign,
                                chief_complaint, stage_history_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, '', '', '', 'scheduled', ?, 'whatsapp', '', '', '', ?, ?, ?)
        `).run(patientId, clinicId, d.name || "Paciente", normalizePhoneDigits(contact.phone), service.price_cents, JSON.stringify([{ stage: "scheduled", at: nowIso, note: `Agendou ${service.name} pelo WhatsApp` }]), nowIso, nowIso);
      }
      db.prepare(`
        INSERT INTO appointments (id, clinic_id, patient_id, professional_id, service_id, kind, title, starts_at, ends_at, duration_min, status,
                                  price_cents, deposit_cents, deposit_status, pix_txid, pix_payload, confirm_token, triage_token, chief_complaint,
                                  channel, confirmed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'consultation', ?, ?, ?, ?, 'confirmed', ?, 0, 'none', '', '', ?, ?, '', 'whatsapp', ?, ?, ?)
      `).run(
        apptId, clinicId, patientId, picked.prof.id, service.id, service.name, picked.check.startsAt, picked.check.endsAt, service.duration_min,
        service.price_cents, `cfm_${crypto.randomBytes(9).toString("base64url")}`, `trg_${crypto.randomBytes(9).toString("base64url")}`, nowIso, nowIso, nowIso,
      );
      db.exec("COMMIT");
      result = { prof: picked.prof, startsAt: picked.check.startsAt, patientId };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* já encerrada */ }
      log.error?.("[agendamento] marcar:", err?.message || err);
      return toTeam(clinicId, contactId, "Tive um problema para marcar. Vou chamar alguém da equipe. 💙");
    }
    dispatchWebhookEvent(db, clinicId, "appointment.created", {
      appointment_id: apptId, patient_id: result.patientId, professional_name: result.prof.name, service_name: service.name, starts_at: result.startsAt, via: "whatsapp",
    }).catch(() => {});
    endSession(contactId);
    return say(clinicId, contactId, `Pronto, marcado! ✅\n*${service.name}* com ${result.prof.name}\n${weekday(result.startsAt.slice(0, 10))}, ${monthDay(result.startsAt)} às ${hhmm(result.startsAt)}.\n\nVou te lembrar antes da consulta. Para remarcar ou cancelar, é só avisar aqui.`);
  }

  async function doReschedule({ s, clinic, clinicId, contactId }) {
    const d = s.data;
    const appt = db.prepare("SELECT * FROM appointments WHERE id = ? AND clinic_id = ?").get(d.apptId, clinicId);
    if (!appt || !["scheduled", "confirmed"].includes(appt.status)) return toTeam(clinicId, contactId, "Vou chamar alguém da equipe para concluir. 💙");
    const nowIso = now();
    db.exec("BEGIN IMMEDIATE");
    let picked;
    try {
      picked = pickProfessional(clinic, s, { excludeAppointmentId: appt.id });
      if (!picked) {
        db.exec("ROLLBACK");
        return slotTaken(clinic, clinicId, contactId);
      }
      db.prepare("UPDATE appointments SET professional_id = ?, starts_at = ?, ends_at = ?, status = 'confirmed', confirmed_at = ?, updated_at = ? WHERE id = ?").run(
        picked.prof.id, picked.check.startsAt, picked.check.endsAt, nowIso, nowIso, appt.id,
      );
      // O novo horário precisa de novos lembretes.
      try { db.prepare("DELETE FROM appointment_reminders WHERE appointment_id = ?").run(appt.id); } catch { /* tabela ainda não existe */ }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* já encerrada */ }
      log.error?.("[agendamento] remarcar:", err?.message || err);
      return toTeam(clinicId, contactId, "Tive um problema para remarcar. Vou chamar alguém da equipe. 💙");
    }
    dispatchWebhookEvent(db, clinicId, "appointment.rescheduled", { appointment_id: appt.id, starts_at: picked.check.startsAt, via: "whatsapp" }).catch(() => {});
    endSession(contactId);
    return say(clinicId, contactId, `Remarcado! ✅\n${weekday(picked.check.startsAt.slice(0, 10))}, ${monthDay(picked.check.startsAt)} às ${hhmm(picked.check.startsAt)} com ${picked.prof.name}.`);
  }

  async function doCancel({ s, clinicId, contactId }) {
    const appt = db.prepare("SELECT * FROM appointments WHERE id = ? AND clinic_id = ?").get(s.data.apptId, clinicId);
    if (!appt || !["scheduled", "confirmed"].includes(appt.status)) return toTeam(clinicId, contactId, "Vou chamar alguém da equipe para concluir. 💙");
    const nowIso = now();
    const note = `[${nowIso.slice(0, 16)}] Cancelada pelo paciente pelo WhatsApp.`;
    db.prepare("UPDATE appointments SET status = 'cancelled', notes = ?, updated_at = ? WHERE id = ?").run(appt.notes ? `${appt.notes}\n${note}` : note, nowIso, appt.id);
    dispatchWebhookEvent(db, clinicId, "appointment.cancelled", { appointmentId: appt.id, patientId: appt.patient_id, via: "whatsapp" }).catch(() => {});
    endSession(contactId);
    return say(clinicId, contactId, "Consulta cancelada. Quando quiser marcar de novo, é só dizer *quero marcar*. 💙");
  }

  wa.setHooks({ onInbound });

  return { onInbound, start, hasActiveSession, getSession };
}
