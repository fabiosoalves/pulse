import assert from "node:assert/strict";
import { openDatabase } from "../server/db.mjs";
import { createWhatsAppBookingService, detectIntent } from "../server/agendamento-wa.mjs";
import { computeAvailableSlots, isProfessionalSlotFree } from "../server/routes-public.mjs";

assert.equal(detectIntent("quero marcar uma consulta"), "marcar");
assert.equal(detectIntent("Preciso remarcar"), "remarcar");
assert.equal(detectIntent("quero cancelar minha consulta"), "cancelar");
assert.equal(detectIntent("bom dia"), null);
assert.equal(detectIntent("x".repeat(200) + " marcar"), null);

const db = openDatabase(":memory:");
const now0 = new Date().toISOString();
db.prepare("INSERT INTO clinics (id, slug, name, specialty, address, created_at, updated_at) VALUES (?,?,?,?,?,?,?)").run("cl1", "teste", "Clínica Teste", "Geral", "Rua A, 1", now0, now0);
db.prepare("INSERT INTO professionals (id, clinic_id, name, role, created_at) VALUES (?,?,?,?,?)").run("pr1", "cl1", "Dra. Ana", "Médica", now0);
db.prepare("INSERT INTO services (id, clinic_id, name, duration_min, price_cents, deposit_cents, created_at) VALUES (?,?,?,?,?,?,?)").run("sv1", "cl1", "Consulta", 30, 20000, 0, now0);
const hours = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, { enabled: true, start: "08:00", end: "17:00", lunchStart: "12:00", lunchEnd: "13:00" }]));
db.prepare("UPDATE clinics SET opening_hours_json = ? WHERE id = 'cl1'").run(JSON.stringify(hours));
const clinic = db.prepare("SELECT * FROM clinics WHERE id = 'cl1'").get();
db.exec("CREATE TABLE IF NOT EXISTS clinic_reminders (clinic_id TEXT PRIMARY KEY, settings_json TEXT, updated_at TEXT)");
db.prepare("INSERT OR REPLACE INTO clinic_reminders VALUES (?, ?, ?)").run(clinic.id, JSON.stringify({ bookingEnabled: true }), "x");
const sent = [];
const wa = { setHooks() {}, sendText: async (_c, _id, text) => sent.push(text) };
const svc = createWhatsAppBookingService(db, wa, { computeSlots: computeAvailableSlots, slotFree: isProfessionalSlotFree, log: { error: console.error } });
const cid = "wac_teste";
db.prepare("INSERT INTO wa_contacts (id, clinic_id, phone, name, created_at) VALUES (?, ?, '5511999990001', 'Teste', 'x')").run(cid, clinic.id);
const tick = () => new Promise((r) => setTimeout(r, 80));
const say = async (t) => { svc.onInbound({ clinicId: clinic.id, contactId: cid, text: t }); await tick(); return sent.at(-1); };
const appts = () => db.prepare("SELECT * FROM appointments WHERE clinic_id='cl1'").all();

// marcar
assert.match(await say("quero marcar"), /nome completo/);
assert.match(await say("Maria da Silva"), /Qual dia/);
assert.match(await say("1"), /Horários livres/);
assert.match(await say("1"), /Responda \*SIM\*/);
assert.equal(appts().length, 0, "nada marcado antes do SIM");
assert.match(await say("sim"), /marcado/);
assert.equal(appts().length, 1);
assert.equal(appts()[0].channel, "whatsapp");
assert.equal(db.prepare("SELECT source FROM patients").get().source, "whatsapp");
assert.equal(svc.hasActiveSession(cid), false);

// remarcar
db.prepare("UPDATE appointments SET starts_at = ?, ends_at = ?").run(new Date(Date.now() + 3 * 86400e3).toISOString().slice(0, 19) + "-03:00", new Date(Date.now() + 3 * 86400e3 + 1800e3).toISOString().slice(0, 19) + "-03:00");
assert.match(await say("preciso remarcar"), /Qual consulta/);
assert.match(await say("1"), /Qual dia/);
await say("1");
assert.match(await say("1"), /Responda \*SIM\*/);
const before = appts()[0].starts_at;
assert.match(await say("sim"), /Remarcado/);
assert.equal(appts().length, 1);
assert.notEqual(appts()[0].starts_at, before);

const farAway = () => db.prepare("UPDATE appointments SET starts_at = ?, ends_at = ?").run(new Date(Date.now() + 3 * 86400e3).toISOString().slice(0, 19) + "-03:00", new Date(Date.now() + 3 * 86400e3 + 1800e3).toISOString().slice(0, 19) + "-03:00");
farAway();
// cancelar: NÃO mantém, SIM cancela
await say("quero cancelar minha consulta");
await say("1");
assert.match(await say("não"), /continua marcada/);
assert.equal(appts()[0].status, "confirmed");
await say("cancelar consulta");
await say("1");
assert.match(await say("sim"), /cancelada/);
assert.equal(appts()[0].status, "cancelled");

// sem consulta futura
assert.match(await say("quero remarcar"), /Não encontrei/);

// 3 respostas inválidas passam para a equipe
await say("quero marcar");
await say("Maria da Silva".replace("Maria", "Ana"));
await say("abc"); await say("abc"); await say("abc");
assert.equal(db.prepare("SELECT needs_human FROM wa_contacts WHERE id=?").get(cid).needs_human, 1);

// desligado: nada acontece
db.prepare("UPDATE clinic_reminders SET settings_json = '{}'").run();
const n = sent.length;
await say("quero marcar");
assert.equal(sent.length, n);
console.log("agendamento-wa: todos os testes passaram");
