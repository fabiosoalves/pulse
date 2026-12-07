import assert from "node:assert/strict";

const L = await import("../server/lembretes.mjs");
const { openDatabase, makeId } = await import("../server/db.mjs");

// puras
assert.equal(L.classifyReply("Sim!"), "yes");
assert.equal(L.classifyReply("  SIM, confirmo "), "yes");
assert.equal(L.classifyReply("Não"), "no");
assert.equal(L.classifyReply("não posso ir"), "no");
assert.equal(L.classifyReply("Quanto custa a consulta de retorno? sim"), null);
assert.equal(L.classifyReply("oi"), null);
assert.equal(L.appointmentTime("2026-12-08T10:00:00"), Date.parse("2026-12-08T13:00:00Z"));
assert.equal(L.appointmentTime("2026-12-08T10:00"), Date.parse("2026-12-08T13:00:00Z"));
assert.equal(L.fillTemplate("Oi {nome}{x}", { nome: "Ana" }), "Oi Ana");
const n = L.normalizeReminderSettings({ enabled: 1, sendFromHour: 30, sendToHour: 3 });
assert.equal(n.sendFromHour, 7); assert.equal(n.sendToHour, 21); assert.equal(n.enabled, true);

// serviço com banco em memória e WhatsApp falso
const db = openDatabase(":memory:");
const now = new Date().toISOString();
const clinicId = makeId("cli");
db.prepare("INSERT INTO clinics (id, slug, name, specialty, address, created_at, updated_at) VALUES (?,?,?,?,?,?,?)").run(clinicId, "teste", "Clínica Teste", "Geral", "Rua A, 1", now, now);
const profId = makeId("pro");
db.prepare("INSERT INTO professionals (id, clinic_id, name, role, created_at) VALUES (?,?,?,?,?)").run(profId, clinicId, "Dra. Ana", "Médica", now);
const patId = makeId("pat");
db.prepare("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES (?,?,?,?,?,?)").run(patId, clinicId, "Maria Souza", "(88) 99999-1234", now, now);

const sp = (ms) => new Date(ms - 3 * 3600_000).toISOString().slice(0, 19); // texto em Brasília
const base = Date.parse("2026-12-07T15:00:00Z"); // 12h em Brasília, dentro do horário de envio
const apptId = makeId("apt");
db.prepare(`INSERT INTO appointments (id, clinic_id, patient_id, professional_id, kind, title, starts_at, ends_at, status, created_at, updated_at)
  VALUES (?,?,?,?, 'consultation','Consulta', ?, ?, 'scheduled', ?, ?)`).run(apptId, clinicId, patId, profId, sp(base + 20 * 3600_000), sp(base + 21 * 3600_000), "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");

const sent = []; const hooks = [];
const contacts = new Map();
const wa = {
  setHooks: (h) => hooks.push(h),
  upsertContact: (cid, { phone, name }) => {
    if (!contacts.has(phone)) { const id = makeId("wac"); db.prepare("INSERT INTO wa_contacts (id, clinic_id, phone, name, created_at) VALUES (?,?,?,?,?)").run(id, cid, phone, name, now); contacts.set(phone, id); }
    return db.prepare("SELECT * FROM wa_contacts WHERE id = ?").get(contacts.get(phone));
  },
  sendText: async (cid, contactId, text, opts) => { sent.push({ text, opts }); return { status: "sent" }; },
};
const svc = L.createRemindersService(db, wa, { log: { error: console.error } });

// desligado por padrão: nada é enviado
assert.equal(await svc.tick(base), 0);
svc.saveSettings(clinicId, { enabled: true });
assert.equal(await svc.tick(base), 1, "d1 deve sair (consulta em 20h)");
assert.match(sent[0].text, /Maria/); assert.match(sent[0].text, /SIM/); assert.match(sent[0].text, /Dra\. Ana/);
assert.equal(await svc.tick(base + 60_000), 0, "não repete o d1");

// fora do horário (3h da manhã em Brasília = 6h UTC)
const night = Date.parse("2026-12-08T06:00:00Z");
db.prepare("UPDATE appointments SET starts_at = ? WHERE id = ?").run(sp(night + 1.5 * 3600_000), apptId);
assert.equal(await svc.tick(night), 0, "não manda de madrugada");

// resposta SIM
const hook = hooks[0].onInbound;
const contactId = contacts.values().next().value;
hook({ clinicId, contactId, text: "Sim!", mediaOnly: false });
const a = db.prepare("SELECT status, confirmed_at FROM appointments WHERE id = ?").get(apptId);
assert.equal(a.status, "confirmed"); assert.ok(a.confirmed_at);
const c = db.prepare("SELECT ai_paused_until FROM wa_contacts WHERE id = ?").get(contactId);
assert.ok(Date.parse(c.ai_paused_until) > Date.now(), "IA fica em pausa para não responder em cima");
await new Promise((r) => setTimeout(r, 10));
assert.match(sent.at(-1).text, /confirmada/i);
hook({ clinicId, contactId, text: "Sim!", mediaOnly: false }); // segunda resposta: sem pendência
assert.equal(sent.filter((s) => /confirmada/i.test(s.text)).length, 1);

// resposta NÃO em outra consulta
const apptB = makeId("apt");
db.prepare(`INSERT INTO appointments (id, clinic_id, patient_id, professional_id, kind, title, starts_at, ends_at, status, created_at, updated_at)
  VALUES (?,?,?,?, 'consultation','Consulta', ?, ?, 'scheduled', ?, ?)`).run(apptB, clinicId, patId, profId, sp(base + 20 * 3600_000), sp(base + 21 * 3600_000), "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
db.prepare("UPDATE appointments SET status='cancelled' WHERE id = ?").run(apptId);
assert.equal(await svc.tick(base), 1);
hook({ clinicId, contactId, text: "não posso", mediaOnly: false });
const b = db.prepare("SELECT status, notes FROM appointments WHERE id = ?").get(apptB);
assert.equal(b.status, "scheduled", "NÃO não cancela sozinho"); assert.match(b.notes, /respondeu NÃO/);
assert.equal(db.prepare("SELECT needs_human FROM wa_contacts WHERE id = ?").get(contactId).needs_human, 1);

// pergunta comum não é tratada como resposta
hook({ clinicId, contactId, text: "qual o valor da consulta?", mediaOnly: false });

// senha de chamada avisada na chegada
const { ensureSenhaSchema } = await import("../server/senhas.mjs");
ensureSenhaSchema(db);
const apptS = makeId("apt");
db.prepare(`INSERT INTO appointments (id, clinic_id, patient_id, professional_id, kind, title, starts_at, ends_at, status, checked_in_at, created_at, updated_at)
  VALUES (?,?,?,?, 'fit_in','Encaixe', ?, ?, 'waiting', ?, ?, ?)`).run(apptS, clinicId, patId, profId, sp(base), sp(base + 1800_000), new Date(base).toISOString(), now, now);
assert.equal(db.prepare("SELECT ticket FROM appointments WHERE id = ?").get(apptS).ticket, "P-01");
const antes = sent.length;
svc.saveSettings(clinicId, { enabled: true, onlyPhones: "11911112222" });
await svc.tick(base + 60_000);
assert.equal(sent.length, antes, "modo teste: telefone fora da lista não recebe senha");
svc.saveSettings(clinicId, { enabled: true, onlyPhones: "" });
await svc.tick(base + 120_000);
const senhaMsgs = sent.slice(antes).filter((m) => /P-01/.test(m.text));
assert.equal(senhaMsgs.length, 1, "senha enviada na chegada");
await svc.tick(base + 180_000);
assert.equal(sent.slice(antes).filter((m) => /P-01/.test(m.text)).length, 1, "senha não repete");

console.log("TODOS OS TESTES PASSARAM");

// ---- API oficial da Meta: o aviso sai por modelo aprovado (vale fora da janela de 24h)
{
  const sentMeta = [];
  const hooks2 = [];
  const wa2 = {
    setHooks: (h) => hooks2.push(h),
    getProvider: () => "meta",
    upsertContact: (cid, { phone, name }) => wa.upsertContact(cid, { phone, name }),
    sendText: async (cid, contactId, text, opts) => { sentMeta.push({ text, opts }); return { status: "sent" }; },
  };
  const svc2 = L.createRemindersService(db, wa2, { log: { error: console.error } });
  svc2.saveSettings(clinicId, { enabled: true, metaTemplateDayBefore: "lembrete_consulta_1dia", metaTemplateTwoHours: "nome invalido!" });
  assert.equal(svc2.getSettings(clinicId).metaTemplateTwoHours, "", "nome de modelo inválido vira vazio");
  const apptC = makeId("apt");
  const pat2 = makeId("pat");
  db.prepare("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES (?,?,?,?,?,?)").run(pat2, clinicId, "João Lima", "(88) 98888-0000", now, now);
  db.prepare(`INSERT INTO appointments (id, clinic_id, patient_id, professional_id, kind, title, starts_at, ends_at, status, created_at, updated_at)
    VALUES (?,?,?,?, 'consultation','Consulta', ?, ?, 'scheduled', ?, ?)`).run(apptC, clinicId, pat2, profId, sp(base + 20 * 3600_000), sp(base + 21 * 3600_000), "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
  db.prepare("UPDATE appointments SET status='cancelled' WHERE id IN (?, ?)").run(apptId, apptB);
  assert.equal(await svc2.tick(base), 1);
  const t = sentMeta.at(-1).opts.template;
  assert.equal(t.name, "lembrete_consulta_1dia");
  assert.equal(t.language, "pt_BR");
  assert.equal(t.params.length, 5);
  assert.equal(t.params[0], "João");
  console.log("META (modelo): OK");
}
