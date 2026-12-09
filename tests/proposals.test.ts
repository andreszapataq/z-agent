import { test } from "node:test";
import assert from "node:assert/strict";
import { fileNameFromHeader, validateProposalParams } from "../lib/proposals";
import { maskTenantTokens } from "../lib/tenant-secrets";
import { summarizeTool } from "../lib/tool-trace";
import { findUnsentProposals, formatUnsentProposals, shortSpanishDate } from "../lib/unsent-proposals";
import { formatDigest } from "../lib/daily-digest";

const VALID = {
  client_type: "ips",
  institution: "Clínica de Prueba",
  contact_name: "Dra. Ana Gómez",
  contact_role: "Jefe de Compras",
  city: "Popayán - Cauca",
  discount: 12,
  payment_terms: "60",
};

test("validateProposalParams: datos completos → params normalizados", () => {
  const r = validateProposalParams({ ...VALID, institution: "  Clínica de Prueba " });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.params, {
    type: "ips",
    institution: "Clínica de Prueba",
    contactName: "Dra. Ana Gómez",
    contactRole: "Jefe de Compras",
    city: "Popayán - Cauca",
    discount: 12,
    paymentTerms: "60",
  });
});

test("validateProposalParams: acepta descuento como texto y plazo en mayúsculas", () => {
  const r = validateProposalParams({ ...VALID, discount: "10", payment_terms: "Contado" });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.params.discount, 10);
    assert.equal(r.params.paymentTerms, "contado");
  }
});

test("validateProposalParams: nunca asume descuento ni plazo", () => {
  const rest: Record<string, unknown> = { ...VALID };
  delete rest.discount;
  delete rest.payment_terms;
  const r = validateProposalParams(rest);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.ok(r.errors.some((e) => e.includes("descuento")));
    assert.ok(r.errors.some((e) => e.includes("condición de pago")));
  }
});

test("validateProposalParams: rechaza descuento fuera de 0–50, tipo y plazo inválidos", () => {
  for (const bad of [
    { discount: 51 },
    { discount: -1 },
    { discount: Number.NaN },
    { client_type: "hospital" },
    { payment_terms: "45" },
    { city: "" },
  ]) {
    const r = validateProposalParams({ ...VALID, ...bad });
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
});

test("fileNameFromHeader: decodifica el header de la API y cae a un nombre genérico", () => {
  assert.equal(
    fileNameFromHeader("Propuesta%20QNA%20-%20Cl%C3%ADnica%20X%20-%20Ana.pdf", "Clínica X"),
    "Propuesta QNA - Clínica X - Ana.pdf"
  );
  assert.equal(fileNameFromHeader(undefined, "Clínica / X*"), "Propuesta - Clínica X.pdf");
  assert.equal(fileNameFromHeader("%E0%A4%A", "Y"), "Propuesta - Y.pdf"); // mal codificado
  assert.equal(fileNameFromHeader("..%2F..%2Fetc.pdf", "Y"), ".. .. etc.pdf"); // sin rutas
});

test("el secreto de la API de propuestas se enmascara para el panel", () => {
  const secret = "sec" + "_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
  const masked = maskTenantTokens({ proposals_api_url: "https://x.test/api/proposals", proposals_api_secret: secret });
  assert.equal(masked.proposals_api_url, "https://x.test/api/proposals");
  assert.ok(!JSON.stringify(masked).includes(secret));
});

test("summarizeTool resume generate_proposal con archivo y estado del CRM", () => {
  const line = summarizeTool(
    "generate_proposal",
    { institution: "Clínica X", discount: 10, payment_terms: "30" },
    JSON.stringify({ status: "sent", file_name: "Propuesta.pdf", crm: "adjunta en HubSpot" }),
    false
  );
  assert.match(line, /Clínica X/);
  assert.match(line, /Propuesta\.pdf/);
  assert.match(line, /adjunta en HubSpot/);
});

test("summarizeTool resume pipeline_summary con el conteo por etapa", () => {
  const line = summarizeTool(
    "pipeline_summary",
    {},
    JSON.stringify({
      pipeline: "Pipeline de ventas",
      stages: [
        { label: "Nuevo contacto", count: 120, closed: false },
        { label: "Propuesta económica enviada", count: 63, closed: false },
        { label: "Perdido", count: 9, closed: true },
      ],
      total: 192,
      open: 183,
    }),
    false
  );
  assert.equal(line, "pipeline_summary → Nuevo contacto: 120, Propuesta económica enviada: 63, Perdido: 9; abiertos: 183");
});

// --- Propuestas generadas sin enviar (resumen diario) ---

const gen = (at: string, contact: string | null, deal: string | null, institution = "Clínica Demo", contactName = "Dra. Ana Gómez") =>
  ({ created_at: at, details: { contact_id: contact, deal_id: deal, institution, contactName } });
const sync = (at: string, contact: string | null, deal: string | null = null) =>
  ({ created_at: at, details: { contact_id: contact, deal_id: deal } });

test("propuestas sin enviar: la que no tiene correo después aparece; la enviada no", () => {
  const out = findUnsentProposals(
    [gen("2026-01-05T20:00:00Z", "c1", null), gen("2026-01-06T15:00:00Z", "c2", "d2", "Hospital Demo", "Sr. Luis Pérez")],
    [sync("2026-01-06T12:05:00Z", "c1")],
    "2026-01-08",
  );
  assert.deepEqual(out.map((p) => [p.institution, p.contactName, p.since]), [["Hospital Demo", "Sr. Luis Pérez", "2026-01-06"]]);
});

test("propuestas sin enviar: coincide por negocio aunque el correo fuera a otro contacto", () => {
  const out = findUnsentProposals([gen("2026-01-05T20:00:00Z", "c1", "d1")], [sync("2026-01-06T12:00:00Z", "c9", "d1")], "2026-01-08");
  assert.equal(out.length, 0);
});

test("propuestas sin enviar: un correo anterior a la generación no cuenta", () => {
  const out = findUnsentProposals([gen("2026-01-06T20:00:00Z", "c1", null)], [sync("2026-01-05T12:00:00Z", "c1")], "2026-01-08");
  assert.equal(out.length, 1);
});

test("propuestas sin enviar: las de hoy y las que no tienen contacto ni negocio no se avisan", () => {
  // 2026-01-08T02:00Z = 7-ene 21:00 en Bogotá (ayer): sí; 13:00Z del 8 = hoy: no.
  const out = findUnsentProposals(
    [gen("2026-01-08T13:00:00Z", "c1", null), gen("2026-01-08T02:00:00Z", "c2", null), gen("2026-01-05T20:00:00Z", null, null)],
    [],
    "2026-01-08",
  );
  assert.deepEqual(out.map((p) => [p.key, p.since]), [["c:c2", "2026-01-07"]]);
});

test("propuestas sin enviar: varias versiones al mismo contacto salen una vez, con la fecha de la primera", () => {
  const out = findUnsentProposals(
    [gen("2026-01-05T20:00:00Z", "c1", null), gen("2026-01-06T20:00:00Z", "c1", null, "Clínica Demo", "Dra. Ana María Gómez")],
    [],
    "2026-01-08",
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].since, "2026-01-05");
  assert.equal(out[0].contactName, "Dra. Ana María Gómez");
});

test("propuestas sin enviar: formato del resumen", () => {
  assert.equal(shortSpanishDate("2026-12-07"), "7-dic");
  assert.deepEqual(formatUnsentProposals([]), []);
  const lines = formatUnsentProposals([{ key: "c:1", institution: "Clínica Demo", contactName: "Dra. Ana Gómez", since: "2026-01-05" }]);
  assert.equal(lines[0], "📄 *Propuestas generadas sin enviar* (1)");
  assert.equal(lines[1], "• Clínica Demo — Dra. Ana Gómez (desde el 5-ene)");
  const body = formatDigest({ overdue: [], today: [], upcoming: [], todayStr: "2026-01-08", followupLines: [], proposalLines: lines });
  assert.match(body, /^☀️ \*Buenos días\*\n\n📄 \*Propuestas generadas sin enviar\* \(1\)/);
  assert.doesNotMatch(body, /Cuando completes alguna/);
});
