"use client";

import { useEffect, useState } from "react";
import styles from "./admin.module.css";

// Sección del panel para el canal de salida (WhatsApp del comercial por
// Kapso) y el catálogo de piezas de la visita virtual (solo lectura).
// Se guarda aparte del cliente: botón "Guardar canal".

type ParamSpec = string | { name: string; value: string };

type Channel = {
  api_key: string | null;
  phone_number_id: string | null;
  display_phone: string | null;
  sender_label: string | null;
  webhook_secret: string | null;
  followup_template_name: string | null;
  followup_template_lang: string;
  followup_template_params: ParamSpec[];
  opt_out_button_index: number | null;
  followups_enabled: boolean;
  virtual_visits_enabled: boolean;
  surgeries_enabled: boolean;
  surgery_template_name: string | null;
  surgery_template_lang: string;
  surgery_template_params: ParamSpec[];
  surgery_image_url: string | null;
  recipient_exclusions: { companies?: string[]; keywords?: string[] };
};

type Piece = {
  id: string;
  slug: string;
  title: string;
  product: string | null;
  especialidades: string[];
  image_url: string;
  template_name: string;
  template_lang: string;
  active: boolean;
};

const EMPTY_FORM = {
  phone_number_id: "",
  display_phone: "",
  sender_label: "",
  api_key: "",
  webhook_secret: "",
  followup_template_name: "",
  followup_template_lang: "es",
  followup_template_params: "first_name, company",
  opt_out_button_index: "",
  followups_enabled: false,
  virtual_visits_enabled: false,
  surgeries_enabled: false,
  surgery_template_name: "",
  surgery_template_lang: "es",
  surgery_template_params: "doctor, patient, material",
  surgery_image_url: "",
  exclusion_companies: "",
  exclusion_keywords: "",
};

const MODE_LABEL: Record<string, string> = {
  off: "apagado (no se envía nada)",
  dry_run: "prueba sin envío (dry_run)",
  sandbox: "sandbox de Kapso (texto, solo números permitidos)",
  live: "real (plantillas)",
};

// "first_name, nombre=company" ↔ ["first_name", {name:"nombre", value:"company"}]
function paramsToText(p: ParamSpec[]): string {
  return (p || []).map((x) => (typeof x === "string" ? x : `${x.name}=${x.value}`)).join(", ");
}
function textToParams(t: string): ParamSpec[] {
  return t
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [a, b] = s.split("=").map((x) => x.trim());
      return b ? { name: a, value: b } : a;
    });
}
const list = (t: string) => t.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);

const sectionTitle = {
  fontSize: 11,
  fontFamily: "var(--font-mono)",
  color: "var(--text3)",
  textTransform: "uppercase" as const,
  letterSpacing: 0.5,
  marginBottom: 4,
};
const hint = { fontSize: 11, color: "var(--text3)", margin: "4px 0 0" };

export default function OutboundChannelSection({
  tenantId,
  showToast,
}: {
  tenantId: string;
  showToast: (msg: string, type?: "success" | "error") => void;
}) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [hints, setHints] = useState<{ api_key: string | null; webhook_secret: string | null }>({ api_key: null, webhook_secret: null });
  const [mode, setMode] = useState<string>("off");
  const [exists, setExists] = useState(false);
  const [pieces, setPieces] = useState<Piece[] | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [chRes, pcRes] = await Promise.all([
          fetch(`/api/admin/tenants/${tenantId}/outbound-channel`),
          fetch(`/api/admin/tenants/${tenantId}/content-pieces`),
        ]);
        if (cancelled) return;
        if (chRes.ok) {
          const data = (await chRes.json()) as { mode: string; channel: Channel | null };
          setMode(data.mode);
          const c = data.channel;
          setExists(Boolean(c));
          setHints({ api_key: c?.api_key || null, webhook_secret: c?.webhook_secret || null });
          setForm(
            c
              ? {
                  phone_number_id: c.phone_number_id || "",
                  display_phone: c.display_phone || "",
                  sender_label: c.sender_label || "",
                  api_key: "",
                  webhook_secret: "",
                  followup_template_name: c.followup_template_name || "",
                  followup_template_lang: c.followup_template_lang || "es",
                  followup_template_params: paramsToText(c.followup_template_params),
                  opt_out_button_index: c.opt_out_button_index == null ? "" : String(c.opt_out_button_index),
                  followups_enabled: c.followups_enabled,
                  virtual_visits_enabled: c.virtual_visits_enabled,
                  surgeries_enabled: c.surgeries_enabled,
                  surgery_template_name: c.surgery_template_name || "",
                  surgery_template_lang: c.surgery_template_lang || "es",
                  surgery_template_params: paramsToText(c.surgery_template_params),
                  surgery_image_url: c.surgery_image_url || "",
                  exclusion_companies: (c.recipient_exclusions?.companies || []).join(", "),
                  exclusion_keywords: (c.recipient_exclusions?.keywords || []).join(", "),
                }
              : EMPTY_FORM
          );
        }
        if (pcRes.ok) setPieces(((await pcRes.json()) as { pieces: Piece[] }).pieces || []);
      } catch {
        if (!cancelled) showToast("No se pudo leer el canal de salida", "error");
      }
    })();
    return () => {
      cancelled = true;
    };
    // showToast se recrea en cada render del padre; solo recargamos al cambiar de tenant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  async function save() {
    setSaving(true);
    try {
      const payload = {
        phone_number_id: form.phone_number_id.trim() || null,
        display_phone: form.display_phone.trim() || null,
        sender_label: form.sender_label.trim() || null,
        // Vacío = conservar el actual (el servidor lo descarta).
        api_key: form.api_key.trim() || null,
        webhook_secret: form.webhook_secret.trim() || null,
        followup_template_name: form.followup_template_name.trim() || null,
        followup_template_lang: form.followup_template_lang.trim() || "es",
        followup_template_params: textToParams(form.followup_template_params),
        opt_out_button_index: form.opt_out_button_index.trim() === "" ? null : Number(form.opt_out_button_index),
        followups_enabled: form.followups_enabled,
        virtual_visits_enabled: form.virtual_visits_enabled,
        surgeries_enabled: form.surgeries_enabled,
        surgery_template_name: form.surgery_template_name.trim() || null,
        surgery_template_lang: form.surgery_template_lang.trim() || "es",
        surgery_template_params: textToParams(form.surgery_template_params),
        surgery_image_url: form.surgery_image_url.trim() || null,
        recipient_exclusions: { companies: list(form.exclusion_companies), keywords: list(form.exclusion_keywords) },
      };
      const res = await fetch(`/api/admin/tenants/${tenantId}/outbound-channel`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Error guardando el canal");
      const c = data.channel as Channel;
      setExists(true);
      setHints({ api_key: c.api_key, webhook_secret: c.webhook_secret });
      setForm((f) => ({ ...f, api_key: "", webhook_secret: "" }));
      showToast("Canal de salida guardado");
    } catch (e) {
      showToast((e as Error).message, "error");
    } finally {
      setSaving(false);
    }
  }

  const input = (key: keyof typeof EMPTY_FORM, label: string, placeholder = "", type = "text") => (
    <div className={styles.formGroup}>
      <label className={styles.formLabel}>{label}</label>
      <input
        className={styles.formInput}
        placeholder={placeholder}
        type={type}
        autoComplete={type === "password" ? "new-password" : undefined}
        value={String(form[key])}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      />
    </div>
  );

  const check = (key: "followups_enabled" | "virtual_visits_enabled" | "surgeries_enabled", label: string) => (
    <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", marginBottom: 8 }}>
      <input type="checkbox" checked={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.checked })} />
      <span className={styles.formLabel} style={{ margin: 0 }}>{label}</span>
    </label>
  );

  return (
    <div style={{ marginTop: 16, paddingTop: 16, borderTop: "1px solid var(--border2)" }}>
      <div style={sectionTitle}>Canal de salida · WhatsApp del comercial (Kapso)</div>
      <p style={{ fontSize: 12, color: "var(--text3)", margin: "0 0 12px" }}>
        Segundo número, solo de salida hacia médicos y contactos: seguimientos automáticos de propuesta
        visitas virtuales y confirmación de cirugías. Lo que entra a ese número nunca llega al agente. Modo actual
        (WA_OUTBOUND_MODE en Vercel): <strong>{MODE_LABEL[mode] || mode}</strong>.
        {!exists && " Este cliente aún no tiene canal."}
      </p>

      <div className={styles.formRow}>
        {input("phone_number_id", "phone_number_id (Kapso)", "1234567890")}
        {input("display_phone", "Número visible", "+57 300 000 0000")}
      </div>
      {input("sender_label", "Nombre del dueño del número (notas y mensajes)", "Nombre del comercial")}

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>API key del proyecto de Kapso</label>
        <input
          className={styles.formInput}
          type="password"
          autoComplete="new-password"
          placeholder={hints.api_key ? `Actual: ${hints.api_key}` : "API key"}
          value={form.api_key}
          onChange={(e) => setForm({ ...form, api_key: e.target.value })}
        />
        {hints.api_key && <p style={hint}>Actual: <code>{hints.api_key}</code>. Déjalo vacío para no cambiarlo.</p>}
      </div>
      <div className={styles.formGroup}>
        <label className={styles.formLabel}>Secreto del webhook (secret_key en Kapso)</label>
        <input
          className={styles.formInput}
          type="password"
          autoComplete="new-password"
          placeholder={hints.webhook_secret ? `Actual: ${hints.webhook_secret}` : "openssl rand -hex 32"}
          value={form.webhook_secret}
          onChange={(e) => setForm({ ...form, webhook_secret: e.target.value })}
        />
        {hints.webhook_secret && <p style={hint}>Actual: <code>{hints.webhook_secret}</code>. Déjalo vacío para no cambiarlo.</p>}
      </div>

      <div className={styles.formRow}>
        {input("followup_template_name", "Plantilla de seguimiento", "nombre_de_plantilla")}
        {input("followup_template_lang", "Idioma", "es")}
      </div>
      <div className={styles.formRow}>
        {input("followup_template_params", "Variables (en orden)", "first_name, company")}
        {input("opt_out_button_index", "Índice del botón de baja", "vacío si no tiene")}
      </div>
      <p style={{ ...hint, marginTop: -8, marginBottom: 12 }}>
        Variables: first_name, company, sender_label. Para parámetros con nombre: nombre=first_name.
      </p>

      <div className={styles.formRow}>
        {input("surgery_template_name", "Plantilla de cirugías", "nombre_de_plantilla")}
        {input("surgery_template_lang", "Idioma", "es")}
      </div>
      <div className={styles.formRow}>
        {input("surgery_template_params", "Variables (en orden)", "doctor, patient, material")}
        {input("surgery_image_url", "Imagen del encabezado", "vacío si la plantilla no lleva")}
      </div>
      <p style={{ ...hint, marginTop: -8, marginBottom: 12 }}>
        Variables: doctor, patient, material, institution, surgery_date, sender_label. Botones de la plantilla, en este
        orden: 0 = confirma, 1 = tiene una pregunta.
      </p>

      <div className={styles.formRow}>
        {input("exclusion_companies", "Empresas excluidas", "texto contenido en el nombre, separadas por coma")}
        {input("exclusion_keywords", "Palabras excluidas", "cargo, especialidad o empresa")}
      </div>

      {check("followups_enabled", "Enviar los seguimientos de propuesta automáticamente")}
      {check("virtual_visits_enabled", "Permitir visitas virtuales desde el agente")}
      {check("surgeries_enabled", "Permitir confirmar cirugías con los médicos desde el agente")}

      <button
        type="button"
        className={`${styles.btn} ${styles.btnOutline} ${styles.btnSm}`}
        onClick={save}
        disabled={saving}
        style={{ width: "100%", marginTop: 4 }}
      >
        {saving ? "Guardando…" : "Guardar canal"}
      </button>

      <div style={{ ...sectionTitle, marginTop: 16 }}>Piezas de la visita virtual</div>
      {pieces === null && <p style={hint}>Cargando…</p>}
      {pieces && pieces.length === 0 && <p style={hint}>No hay piezas. Se cargan en la tabla wa_content_pieces de Supabase.</p>}
      {pieces && pieces.length > 0 && (
        <div style={{ background: "var(--bg2)", border: "1px solid var(--border2)", borderRadius: 8, padding: 12, fontSize: 12 }}>
          {pieces.map((p) => (
            <div key={p.id} style={{ display: "flex", gap: 8, alignItems: "baseline", padding: "3px 0", color: p.active ? "var(--text2)" : "var(--text3)" }}>
              <span style={{ flex: 1 }}>
                {p.title}
                {p.product ? ` · ${p.product}` : ""}
                {p.especialidades?.length ? ` · ${p.especialidades.join(", ")}` : ""}
              </span>
              <code style={{ fontSize: 10, color: "var(--text3)" }}>{p.slug}</code>
              <code style={{ fontSize: 10, color: "var(--text3)" }}>{p.template_name}</code>
              <a href={p.image_url} target="_blank" rel="noreferrer" style={{ fontSize: 10, color: "var(--text3)" }}>imagen</a>
              {!p.active && <span style={{ fontSize: 10 }}>(inactiva)</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
