import { safeError } from "../safe-error";
import { shortSpanishDate } from "../unsent-proposals";
import type { KvStore } from "./kv";
import { isAllowedRecipient, type OutboundMode } from "./mode";
import {
  buildTemplateParams,
  exclusionReason,
  firstNameOf,
  isOptOutError,
  pickWhatsAppMobile,
  renderPreview,
} from "./recipients";
import { OutboundSendError, type SendOutcome, type SendRequest } from "./sender";
import { senderLabel, type OptOutRepo, type OutboundRepo } from "./followups";
import type { HubSpotOutboundClient } from "./hubspot-client";
import { OPT_OUT_PAYLOAD, type ContentPiece, type OutboundChannel } from "./types";

// ============================================================
// Flujo 2: visita virtual bajo demanda
// ============================================================
// El comercial le pide al agente enviar una pieza (imagen + plantilla) a uno
// o varios contactos desde SU número. Dos pasos, con confirmación en medio:
//   prepare_virtual_visit  valida destinatarios y guarda la vista previa en
//                          Redis (TTL 30 min) con un id
//   send_virtual_visit     recibe SOLO ese id; lo consume una vez (GETDEL) y
//                          envía. Rechaza el id si se creó en el mismo turno:
//                          tiene que haber un mensaje del comercial (el "sí")
//                          entre la vista previa y el envío.

export const MAX_VV_RECIPIENTS = 10;
export const VV_PREVIEW_TTL_SECONDS = 30 * 60;
// Ventana para avisar que un contacto ya recibió la misma pieza.
export const VV_REPEAT_DAYS = 30;

export type VisitHistoryRepo = {
  // Último envío real (no fallido) de la pieza a cada número desde sinceIso.
  lastVisitByPhone(tenantId: string, pieceSlug: string, phones: string[], sinceIso: string): Promise<Map<string, string>>;
};

export type PieceRepo = {
  listActive(tenantId: string): Promise<ContentPiece[]>;
  getBySlug(tenantId: string, slug: string): Promise<ContentPiece | null>;
};

export type VirtualVisitDeps = {
  now(): Date;
  mode: OutboundMode;
  allowlist: Set<string>;
  kv: KvStore | null;
  hubspot: Pick<HubSpotOutboundClient, "getContacts" | "createNote">;
  pieces: PieceRepo;
  optOuts: Pick<OptOutRepo, "isOptedOut" | "add">;
  outbound: OutboundRepo & VisitHistoryRepo;
  send(req: SendRequest): Promise<SendOutcome>;
  log(action: string, details: Record<string, unknown>): Promise<void>;
  newId(): string;
};

// Quién pide y en qué turno de la conversación (un processMessage = un turno).
export type VvContext = { tenantId: string; requester: string; turnId: string; channel: OutboundChannel };

type Recipient = { contactId: string; name: string; firstName: string; company: string | null; phone: string };
type Excluded = { contactId: string; name: string; reason: string };

type StoredPreview = {
  id: string;
  tenantId: string;
  requester: string;
  turnId: string;
  createdAt: string;
  piece: Pick<ContentPiece, "slug" | "title" | "image_url" | "template_name" | "template_lang" | "template_params">;
  recipients: Recipient[];
};

const key = (tenantId: string, id: string) => `wa:vv:${tenantId}:${id}`;

function fullName(c: { firstName?: string; lastName?: string }): string {
  return [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || "(sin nombre)";
}

export async function listContentPieces(tenantId: string, pieces: PieceRepo) {
  const list = await pieces.listActive(tenantId);
  return list.map((p) => ({ slug: p.slug, title: p.title, product: p.product, especialidades: p.especialidades }));
}

export async function prepareVirtualVisit(
  ctx: VvContext,
  input: { contactIds: string[]; pieceSlug: string },
  deps: VirtualVisitDeps
): Promise<Record<string, unknown>> {
  if (!deps.kv) return { status: "error", error: "La visita virtual no está disponible: falta el almacén temporal (Upstash)." };
  const ids = Array.from(new Set((input.contactIds || []).map(String).filter(Boolean)));
  if (ids.length === 0) return { status: "error", error: "Indica al menos un contacto (contact_ids de search_contact)." };
  if (ids.length > MAX_VV_RECIPIENTS) {
    return {
      status: "error",
      error: `Son ${ids.length} contactos: el máximo por confirmación es ${MAX_VV_RECIPIENTS}. Más que eso es un envío masivo y no va por aquí.`,
    };
  }

  const piece = await deps.pieces.getBySlug(ctx.tenantId, String(input.pieceSlug || ""));
  if (!piece || !piece.active) return { status: "error", error: `No encontré la pieza "${input.pieceSlug}". Usa list_content_pieces.` };

  const contacts = await deps.hubspot.getContacts(ids);
  const found = new Set(contacts.map((c) => c.id));
  const recipients: Recipient[] = [];
  const excluded: Excluded[] = ids.filter((id) => !found.has(id)).map((id) => ({ contactId: id, name: "(no encontrado)", reason: "no existe en el CRM" }));
  const seenPhones = new Set<string>();

  for (const c of contacts) {
    const name = fullName(c);
    const exclusion = exclusionReason({ company: c.company, jobtitle: c.jobtitle, especialidad: c.especialidad }, ctx.channel.recipient_exclusions);
    if (exclusion) {
      excluded.push({ contactId: c.id, name, reason: exclusion });
      continue;
    }
    const phone = pickWhatsAppMobile(c.mobile, c.phone);
    if (!phone) {
      excluded.push({ contactId: c.id, name, reason: "sin celular válido (+57 y 10 dígitos)" });
      continue;
    }
    if (seenPhones.has(phone)) {
      excluded.push({ contactId: c.id, name, reason: "celular repetido en esta lista" });
      continue;
    }
    if (await deps.optOuts.isOptedOut(ctx.tenantId, phone)) {
      excluded.push({ contactId: c.id, name, reason: "se dio de baja de los mensajes" });
      continue;
    }
    const firstName = firstNameOf(c.firstName);
    const params = buildTemplateParams(piece.template_params, {
      first_name: firstName,
      company: c.company,
      piece_title: piece.title,
      sender_label: ctx.channel.sender_label,
    });
    if (!firstName || !params.ok) {
      excluded.push({ contactId: c.id, name, reason: `falta un dato de la plantilla (${params.ok ? "first_name" : params.missing})` });
      continue;
    }
    if (!isAllowedRecipient(deps.mode, phone, deps.allowlist)) {
      excluded.push({ contactId: c.id, name, reason: "fuera de la lista de números de prueba" });
      continue;
    }
    seenPhones.add(phone);
    recipients.push({ contactId: c.id, name, firstName, company: c.company || null, phone });
  }

  if (recipients.length === 0) {
    return { status: "nothing_to_send", piece: piece.title, excluded };
  }

  const preview: StoredPreview = {
    id: deps.newId(),
    tenantId: ctx.tenantId,
    requester: ctx.requester,
    turnId: ctx.turnId,
    createdAt: deps.now().toISOString(),
    piece: {
      slug: piece.slug,
      title: piece.title,
      image_url: piece.image_url,
      template_name: piece.template_name,
      template_lang: piece.template_lang,
      template_params: piece.template_params,
    },
    recipients,
  };
  await deps.kv.set(key(ctx.tenantId, preview.id), JSON.stringify(preview), VV_PREVIEW_TTL_SECONDS);
  await deps.log("wa_vv_prepared", { preview_id: preview.id, piece: piece.slug, recipients: recipients.length, excluded: excluded.length });

  // Quién ya recibió esta pieza hace poco. Solo informa: decide el comercial.
  // Si la consulta falla, la vista previa sale igual y lo dice.
  let lastVisits = new Map<string, string>();
  let repeatCheckFailed = false;
  try {
    const since = new Date(deps.now().getTime() - VV_REPEAT_DAYS * 24 * 60 * 60 * 1000).toISOString();
    lastVisits = await deps.outbound.lastVisitByPhone(ctx.tenantId, piece.slug, recipients.map((r) => r.phone), since);
  } catch (err) {
    repeatCheckFailed = true;
    console.error("[virtual-visit] visitas anteriores", safeError(err));
  }
  const alreadySentOn = (phone: string) => {
    const at = lastVisits.get(phone);
    return at ? shortSpanishDate(new Date(at).toLocaleDateString("en-CA", { timeZone: "America/Bogota" })) : undefined;
  };

  const first = recipients[0];
  return {
    status: "preview",
    preview_id: preview.id,
    expires_in_minutes: VV_PREVIEW_TTL_SECONDS / 60,
    sender: { label: senderLabel(ctx.channel), phone: ctx.channel.display_phone || null },
    piece: { title: piece.title, image_url: piece.image_url },
    text_example: renderPreview(piece.body_preview, {
      first_name: first.firstName,
      company: first.company,
      piece_title: piece.title,
      sender_label: ctx.channel.sender_label,
    }),
    recipients: recipients.map((r) => {
      const sentOn = alreadySentOn(r.phone);
      return { name: r.name, company: r.company, phone: r.phone, ...(sentOn ? { already_sent_on: sentOn } : {}) };
    }),
    excluded,
    ...(repeatCheckFailed ? { repeat_check_failed: true } : {}),
    mode: deps.mode,
  };
}

export async function sendVirtualVisit(
  ctx: VvContext,
  input: { previewId: string },
  deps: VirtualVisitDeps
): Promise<Record<string, unknown>> {
  if (!deps.kv) return { status: "rejected", error: "La visita virtual no está disponible: falta el almacén temporal (Upstash)." };
  const id = String(input.previewId || "").trim();
  const reject = async (reason: string) => {
    await deps.log("wa_vv_rejected", { preview_id: id || null, reason });
    return { status: "rejected", error: reason };
  };
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return reject("preview_id inválido: prepara la visita con prepare_virtual_visit.");

  const raw = await deps.kv.get(key(ctx.tenantId, id));
  if (!raw) return reject("Esa vista previa no existe o ya venció (30 min). Vuelve a prepararla.");
  let preview: StoredPreview;
  try {
    preview = JSON.parse(raw) as StoredPreview;
  } catch {
    return reject("Vista previa dañada. Vuelve a prepararla.");
  }
  if (preview.tenantId !== ctx.tenantId || preview.requester !== ctx.requester) {
    return reject("Esa vista previa no es de esta conversación.");
  }
  if (preview.turnId === ctx.turnId) {
    return reject("Primero muéstrale la vista previa al usuario y espera su confirmación explícita en un mensaje nuevo.");
  }
  // Se consume una sola vez: si otro proceso la tomó entre el get y aquí, no se envía.
  if (!(await deps.kv.getDel(key(ctx.tenantId, id)))) return reject("Esa vista previa ya se usó.");

  const results: Array<Record<string, unknown>> = [];
  for (const r of preview.recipients) {
    if (await deps.optOuts.isOptedOut(ctx.tenantId, r.phone)) {
      results.push({ name: r.name, phone: r.phone, status: "skipped", reason: "se dio de baja" });
      continue;
    }
    const params = buildTemplateParams(preview.piece.template_params, {
      first_name: r.firstName,
      company: r.company,
      piece_title: preview.piece.title,
      sender_label: ctx.channel.sender_label,
    });
    if (!params.ok) {
      results.push({ name: r.name, phone: r.phone, status: "skipped", reason: `falta ${params.missing}` });
      continue;
    }
    let outcome: SendOutcome;
    try {
      outcome = await deps.send({
        channel: ctx.channel,
        to: r.phone,
        kind: "virtual_visit",
        template: {
          name: preview.piece.template_name,
          lang: preview.piece.template_lang || "es",
          body: params.params,
          headerImageUrl: preview.piece.image_url,
          quickReplyPayloads:
            ctx.channel.opt_out_button_index != null ? [{ index: ctx.channel.opt_out_button_index, payload: OPT_OUT_PAYLOAD }] : [],
        },
      });
    } catch (err) {
      const message = err instanceof OutboundSendError ? err.message : safeError(err).message;
      if (err instanceof OutboundSendError && isOptOutError(err.info)) {
        await deps.optOuts.add(ctx.tenantId, r.phone, "api_error").catch(() => undefined);
      }
      results.push({ name: r.name, phone: r.phone, status: "failed", reason: message });
      continue;
    }
    if (outcome.status === "blocked") {
      results.push({ name: r.name, phone: r.phone, status: "not_sent", reason: outcome.reason });
      continue;
    }
    if (outcome.status === "dry_run") {
      results.push({ name: r.name, phone: r.phone, status: "dry_run", reason: "modo prueba: no se envió nada real" });
      continue;
    }

    const crmErrors: string[] = [];
    try {
      await deps.outbound.insert({
        tenant_id: ctx.tenantId,
        kind: "virtual_visit",
        contact_id: r.contactId,
        recipient_name: r.name,
        phone: r.phone,
        template_name: preview.piece.template_name,
        piece_slug: preview.piece.slug,
        piece_title: preview.piece.title,
        mode: outcome.mode,
        wamid: outcome.wamid,
        status: "accepted",
        requested_by: ctx.requester,
      });
    } catch (err) {
      console.error("[virtual-visit] registro de envío", safeError(err));
    }
    try {
      const body = `Visita virtual por WhatsApp: ${preview.piece.title} · enviada desde el número de ${senderLabel(ctx.channel)}`;
      await deps.hubspot.createNote({ contactId: r.contactId, body: outcome.mode === "sandbox" ? `[Sandbox] ${body}` : body });
    } catch (err) {
      crmErrors.push(safeError(err).message);
    }
    results.push({
      name: r.name,
      phone: r.phone,
      status: "sent",
      wamid: outcome.wamid,
      ...(crmErrors.length ? { crm_note: `no se pudo crear la nota: ${crmErrors.join(" · ")}` } : {}),
    });
  }

  await deps.log("wa_vv_sent", {
    preview_id: id,
    piece: preview.piece.slug,
    results: results.map((r) => ({ status: r.status, reason: r.reason ?? null, wamid: r.wamid ?? null })),
  });
  return { status: "done", piece: preview.piece.title, mode: deps.mode, results };
}
