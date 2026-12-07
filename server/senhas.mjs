/**
 * Senha de chamada: o número que o paciente recebe na chegada e que a TV da recepção mostra.
 *
 * - É gerada UMA vez, quando o paciente chega (check-in), e não muda mais naquele dia.
 * - A sequência é por clínica e por dia (horário de Brasília): P-01, P-02, ...
 * - Um gatilho do próprio banco cuida disso, então vale para qualquer caminho que registre a chegada
 *   (recepção, chamada direta, encaixe, link do paciente).
 */
export function ensureSenhaSchema(db) {
  const cols = db.prepare("PRAGMA table_info(appointments)").all().map((c) => c.name);
  if (!cols.includes("ticket")) db.exec("ALTER TABLE appointments ADD COLUMN ticket TEXT DEFAULT NULL");
  if (!cols.includes("ticket_seq")) db.exec("ALTER TABLE appointments ADD COLUMN ticket_seq INTEGER DEFAULT NULL");
  if (!cols.includes("ticket_day")) db.exec("ALTER TABLE appointments ADD COLUMN ticket_day TEXT DEFAULT NULL");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_appt_ticket_day ON appointments(clinic_id, ticket_day);
    DROP TRIGGER IF EXISTS trg_senha_update;
    DROP TRIGGER IF EXISTS trg_senha_insert;
    CREATE TRIGGER trg_senha_update AFTER UPDATE OF checked_in_at ON appointments
    WHEN NEW.checked_in_at IS NOT NULL AND NEW.ticket IS NULL
    BEGIN
      UPDATE appointments SET
        ticket_day = date(NEW.checked_in_at, '-3 hours'),
        ticket_seq = (SELECT COALESCE(MAX(ticket_seq), 0) + 1 FROM appointments
                      WHERE clinic_id = NEW.clinic_id AND ticket_day = date(NEW.checked_in_at, '-3 hours')),
        ticket = 'P-' || printf('%02d', (SELECT COALESCE(MAX(ticket_seq), 0) + 1 FROM appointments
                      WHERE clinic_id = NEW.clinic_id AND ticket_day = date(NEW.checked_in_at, '-3 hours')))
      WHERE id = NEW.id;
    END;
    CREATE TRIGGER trg_senha_insert AFTER INSERT ON appointments
    WHEN NEW.checked_in_at IS NOT NULL AND NEW.ticket IS NULL
    BEGIN
      UPDATE appointments SET
        ticket_day = date(NEW.checked_in_at, '-3 hours'),
        ticket_seq = (SELECT COALESCE(MAX(ticket_seq), 0) + 1 FROM appointments
                      WHERE clinic_id = NEW.clinic_id AND ticket_day = date(NEW.checked_in_at, '-3 hours')),
        ticket = 'P-' || printf('%02d', (SELECT COALESCE(MAX(ticket_seq), 0) + 1 FROM appointments
                      WHERE clinic_id = NEW.clinic_id AND ticket_day = date(NEW.checked_in_at, '-3 hours')))
      WHERE id = NEW.id;
    END;
  `);
}
