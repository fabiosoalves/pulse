import React, { useCallback, useEffect, useState } from "react";
import { Loader2, Save } from "lucide-react";
import { api, ApiError, type ReminderSettings, type ReminderLog } from "../lib/api";

const KIND: Record<string, string> = { d1: "1 dia antes", h2: "2 horas antes", senha: "senha na chegada" };
const REPLY: Record<string, string> = { yes: "Confirmou", no: "Não poderá ir" };

/**
 * Lembretes de consulta pelo WhatsApp. Ligado por clínica; o servidor só envia entre as horas escolhidas.
 * Quem garante a permissão (gestão) é o servidor.
 */
export const LembretesPanel: React.FC<{
  clinicId?: string;
  onNotice: (tone: "ok" | "err", text: string) => void;
}> = ({ clinicId, onNotice }) => {
  const [settings, setSettings] = useState<ReminderSettings | null>(null);
  const [recent, setRecent] = useState<ReminderLog[]>([]);
  const [denied, setDenied] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.lembretes.get();
      setSettings(r.settings);
      setRecent(r.recent);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setDenied(true);
      else onNotice("err", err instanceof ApiError ? err.message : "Não foi possível carregar os lembretes.");
    }
  }, [onNotice]);

  useEffect(() => {
    void load();
  }, [load, clinicId]);

  if (denied) return null;
  if (!settings) {
    return (
      <div className="panel wa-config">
        <p className="wa-wait">
          <Loader2 size={16} className="wa-spin" /> Carregando…
        </p>
      </div>
    );
  }

  const set = <K extends keyof ReminderSettings>(key: K, value: ReminderSettings[K]) =>
    setSettings({ ...settings, [key]: value });

  const save = async () => {
    setBusy(true);
    try {
      const r = await api.lembretes.save(settings);
      setSettings(r.settings);
      onNotice("ok", "Lembretes salvos.");
      void load();
    } catch (err) {
      onNotice("err", err instanceof ApiError ? err.message : "Não foi possível salvar.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel wa-config">
      <div>
        <p className="panel-title">Lembretes de consulta</p>
        <p className="panel-sub">
          O WhatsApp da clínica avisa o paciente e pede confirmação. Precisa do WhatsApp conectado. Quem responde NÃO vai
          para a equipe remarcar; a consulta não é cancelada sozinha.
        </p>
      </div>
      <fieldset className="tm-fieldset" disabled={busy}>
        <label className="wa-check">
          <input type="checkbox" checked={settings.enabled} onChange={(e) => set("enabled", e.target.checked)} />
          Enviar lembretes automáticos
        </label>
        <label className="wa-field">
          <span>Modo teste: enviar só para estes telefones (deixe vazio para enviar a todos)</span>
          <input className="input" placeholder="11999990000, 11988887777" value={settings.onlyPhones} onChange={(e) => set("onlyPhones", e.target.value)} />
        </label>
        <label className="wa-check">
          <input type="checkbox" checked={settings.dayBefore} onChange={(e) => set("dayBefore", e.target.checked)} />
          Avisar 1 dia antes
        </label>
        <label className="wa-check">
          <input type="checkbox" checked={settings.twoHours} onChange={(e) => set("twoHours", e.target.checked)} />
          Avisar 2 horas antes
        </label>
        <label className="wa-check">
          <input type="checkbox" checked={settings.askConfirmation} onChange={(e) => set("askConfirmation", e.target.checked)} />
          Pedir que o paciente responda SIM ou NÃO
        </label>
        <label className="wa-check">
          <input type="checkbox" checked={settings.ticketMessage} onChange={(e) => set("ticketMessage", e.target.checked)} />
          Avisar a senha de chamada quando o paciente chegar
        </label>
        <label className="wa-check">
          <input type="checkbox" checked={Boolean(settings.bookingEnabled)} onChange={(e) => set("bookingEnabled", e.target.checked)} />
          Deixar o paciente marcar, remarcar e cancelar consulta pelo WhatsApp
        </label>
        <div className="wa-fields">
          <div className="field">
            <label className="field-label" htmlFor="lem-de">Enviar a partir das</label>
            <input id="lem-de" type="number" min={0} max={23} className="input" value={settings.sendFromHour} onChange={(e) => set("sendFromHour", Number(e.target.value))} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="lem-ate">Até as</label>
            <input id="lem-ate" type="number" min={1} max={23} className="input" value={settings.sendToHour} onChange={(e) => set("sendToHour", Number(e.target.value))} />
            <span className="field-hint">Horário de Brasília. Fora dessa janela nada é enviado.</span>
          </div>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="lem-d1">Mensagem de 1 dia antes</label>
          <textarea id="lem-d1" className="input" rows={3} maxLength={700} value={settings.dayBeforeText} onChange={(e) => set("dayBeforeText", e.target.value)} />
          <span className="field-hint">Use {"{nome}"}, {"{clinica}"}, {"{data}"}, {"{hora}"}, {"{profissional}"} e {"{pedido}"} (o pedido de SIM ou NÃO).</span>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="lem-h2">Mensagem de 2 horas antes</label>
          <textarea id="lem-h2" className="input" rows={2} maxLength={700} value={settings.twoHoursText} onChange={(e) => set("twoHoursText", e.target.value)} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="lem-t1">Modelo da Meta: 1 dia antes (API oficial)</label>
          <input id="lem-t1" className="input" maxLength={200} placeholder="ex.: lembrete_consulta_1dia" value={settings.metaTemplateDayBefore} onChange={(e) => set("metaTemplateDayBefore", e.target.value.trim())} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="lem-t2">Modelo da Meta: 2 horas antes (API oficial)</label>
          <input id="lem-t2" className="input" maxLength={200} placeholder="ex.: lembrete_consulta_2h" value={settings.metaTemplateTwoHours} onChange={(e) => set("metaTemplateTwoHours", e.target.value.trim())} />
          <span className="field-hint">
            Só para quem usa a API oficial da Meta: fora da janela de 24h ela exige modelo aprovado. Deixe vazio nos outros
            provedores. As variáveis seguem a ordem descrita no README.
          </span>
        </div>
        <div className="wa-config-actions">
          <button type="button" className="btn btn-primary" onClick={() => void save()}>
            <Save size={16} /> Salvar lembretes
          </button>
        </div>
      </fieldset>
      {recent.length > 0 && (
        <div>
          <p className="panel-title">Últimos lembretes</p>
          <ul className="field-hint">
            {recent.slice(0, 8).map((r, i) => (
              <li key={`${r.sentAt || r.startsAt}-${i}`}>
                {r.patientName || "Paciente"} · {KIND[r.kind] || r.kind} ·{" "}
                {r.status === "sent" ? "enviado" : r.status === "failed" ? `falhou (${r.error || "sem detalhe"})` : "pendente"}
                {r.reply ? ` · ${REPLY[r.reply] || r.reply}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};
