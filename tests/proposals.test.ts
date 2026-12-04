import { test } from "node:test";
import assert from "node:assert/strict";
import { fileNameFromHeader, validateProposalParams } from "../lib/proposals";
import { maskTenantTokens } from "../lib/tenant-secrets";
import { summarizeTool } from "../lib/tool-trace";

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
