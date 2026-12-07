import { openDatabase } from "../server/db.mjs";
import { ensureSenhaSchema } from "../server/senhas.mjs";
const db = openDatabase(":memory:");
db.exec("PRAGMA foreign_keys = OFF");
ensureSenhaSchema(db); ensureSenhaSchema(db);
const cols = db.prepare("PRAGMA table_info(appointments)").all().filter(c => c.notnull && c.dflt_value === null && !c.pk).map(c => c.name);
console.log("obrigatórias:", cols.join(","));
const ins = (id, clinic, checked) => {
  const v = { id, clinic_id: clinic, patient_id: "p", professional_id: "pr", service_id: "s", kind: "consultation", title: "x", starts_at: "2026-12-07T10:00:00-03:00", ends_at: "2026-12-07T10:30:00-03:00", status: "scheduled", created_at: "x", updated_at: "x", checked_in_at: checked };
  const keys = Object.keys(v).filter(k => cols.includes(k) || k === "id" || k === "checked_in_at" || k === "clinic_id");
  for (const c of cols) if (!(c in v)) v[c] = "x";
  const all = [...new Set([...keys, ...cols])];
  db.prepare(`INSERT INTO appointments (${all.join(",")}) VALUES (${all.map(() => "?").join(",")})`).run(...all.map(k => v[k]));
};
ins("a1", "c1", null); ins("a2", "c1", null); ins("a3", "c1", null); ins("b1", "c2", null);
const now = "2026-12-07T14:00:00.000Z";
for (const id of ["a2", "a1"]) db.prepare("UPDATE appointments SET status='waiting', checked_in_at=? WHERE id=?").run(now, id);
db.prepare("UPDATE appointments SET checked_in_at=? WHERE id='b1'").run(now);
db.prepare("UPDATE appointments SET checked_in_at=? WHERE id='a1'").run("2026-12-07T15:30:00.000Z"); // reentrada: não muda
ins("a4", "c1", "2026-12-07T16:00:00.000Z"); // já nasce com chegada
ins("a5", "c1", "2026-12-08T04:00:00.000Z"); // 01h em Brasília de 08/12? (04Z-3h = 01h do dia 08): novo dia
const tk = Object.fromEntries(db.prepare("SELECT id, ticket FROM appointments").all().map((r) => [r.id, r.ticket]));
const assert = (c, m) => { if (!c) { console.error("FALHOU:", m); process.exit(1); } };
assert(tk.a3 === null, "quem não chegou não tem senha");
assert(tk.a2 === "P-01" && tk.a1 === "P-02", "senha segue a ordem de chegada");
assert(tk.a4 === "P-03", "encaixe que já nasce com chegada recebe a próxima");
assert(tk.b1 === "P-01", "outra clínica começa do 01");
assert(tk.a5 === "P-01", "novo dia recomeça do 01");
console.log("SENHAS: TODOS OS TESTES PASSARAM");
