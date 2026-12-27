import Anthropic from "@anthropic-ai/sdk";
import { Tenant } from "./tenants";
import { getCrmAdapter } from "./crm";
import { DealStage, TaskPriority } from "./crm/types";
import { createAdminClient } from "./supabase";
import { loadConversationHistory, saveConversationTurn, TaskRef } from "./conversation";
import type { AgentInput } from "./inbound";
import { formatForWhatsApp } from "./whatsapp-format";
import { summarizeTool, stripInternalTrace } from "./tool-trace";
import { ORDER_PLACEHOLDER, carriesOrderDetails, looksLikeSurgeryOrder, maskLongNumbers } from "./patient-data";
import { safeError, type HttpErrorLike } from "./safe-error";
import { deliverProposal, validateProposalParams } from "./proposals";
import { randomUUID } from "crypto";
import type { OutboundChannel } from "./outbound/types";
import { getOutboundMode } from "./outbound/mode";
import { followupRepo, loadOutboundChannel, pieceRepo } from "./outbound/store";
import { senderLabel } from "./outbound/followups";
import { FOLLOWUP_SEND_LABEL, addDays, bogotaDate, endOfBogotaDay } from "./outbound/schedule";
import { listContentPieces, prepareVirtualVisit, sendVirtualVisit, MAX_VV_RECIPIENTS } from "./outbound/virtual-visit";
import { listSurgeries, prepareSurgery, recordSurgery, sendSurgery, surgeriesReady } from "./outbound/surgery";
import { surgeryDeps, virtualVisitDeps } from "./outbound/runtime";

// Modelo del agente: Claude vía la API de Anthropic. Se puede cambiar sin
// deploy de código con la variable AGENT_MODEL.
const DEFAULT_MODEL = "claude-sonnet-5-6";

let _anthropic: Anthropic | null = null;
function getAnthropic(): Anthropic {
  if (!_anthropic) {
    _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _anthropic;
}

// Definiciones de tools en formato "function" (JSON Schema). Se convierten al
// formato de tools de Claude al final (ver TOOLS).
type FunctionDef = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

// Argumentos que el modelo manda a las herramientas: la unión de los campos que
// declaran los JSON Schema de FUNCTION_DEFS. No se validan en runtime (el
// modelo sigue el schema y los adapters validan lo crítico); cada herramienta
// usa solo los suyos, por eso los obligatorios de una figuran como string.
type ToolInput = {
  query: string;
  names?: string[];
  contact_id: string;
  company_id?: string;
  parent_company_id?: string;
  deal_id: string;
  task_id: string;
  firstname: string;
  lastname?: string;
  jobtitle?: string;
  especialidad?: string;
  mobile?: string;
  phone?: string;
  email?: string;
  city?: string;
  domain?: string;
  name: string;
  amount?: number;
  stage?: string;
  note: string;
  title: string;
  due_date: string;
  due_time?: string;
  priority?: TaskPriority;
  is_appointment?: boolean;
  from_date: string;
  to_date: string;
  include_completed?: boolean;
  allow_duplicate?: boolean;
  without_company?: boolean;
  client_type?: string;
  institution?: string;
  contact_name?: string;
  contact_role?: string;
  discount?: number;
  payment_terms?: string;
  followup_id?: string;
  contact_ids?: string[];
  piece_slug?: string;
  preview_id?: string;
  treatment?: string;
  patient?: string;
  material?: string;
  surgery_date?: string;
  surgery_id?: string;
};

const FUNCTION_DEFS: FunctionDef[] = [
  {
    type: "function",
    function: {
      name: "search_contact",
      description:
        "Busca contactos en el CRM por nombre, apellido, correo, empresa o número de teléfono (celular o fijo, en cualquier formato). Devuelve nombre, cargo, especialidad, empresa asociada (con su id, su tipo en `companyType` y su 'Ciudad - Departamento' en `companyLocation`), ciudad, celular (`mobile`), fijo (`phone`) y correo.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Nombre, correo, empresa o número a buscar" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_company",
      description:
        "Verifica si una o varias EMPRESAS (compañías/cuentas) ya existen en el CRM. Pasa TODOS los nombres en un solo llamado — la tool los busca en paralelo. Úsalo siempre que el usuario pregunte qué empresas existen, cuáles faltan por crear, o si una empresa está registrada. NO uses search_contact para esto: las empresas son un objeto distinto de los contactos. Cada resultado trae `status` y los `matches` encontrados, cada uno con su `id` (úsalo como company_id), su ciudad, su departamento (`state`) y su tipo (`type`).",
      parameters: {
        type: "object",
        properties: {
          names: {
            type: "array",
            items: { type: "string" },
            description: "Nombres de las empresas a verificar (uno o varios). Pásalos todos juntos en un solo llamado.",
          },
        },
        required: ["names"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_contact",
      description:
        "Crea un contacto nuevo. ANTES: búscalo con search_contact y busca su empresa con search_company para obtener company_id (si hay sede en su ciudad, usa la sede). El sistema valida y normaliza: celular → Móvil, fijo → Teléfono (+57 y 10 dígitos), nombres, ciudad con tildes, especialidad de la lista; asigna propietario y etapa Lead. Si responde `possible_duplicate`, NO se creó: muéstrale al usuario los contactos parecidos y pregunta. Si responde con error de validación, pídele al usuario el dato que falta.",
      parameters: {
        type: "object",
        properties: {
          firstname: { type: "string", description: "Nombre(s), sin 'Dr.'/'Dra.' (ej. 'Juan Carlos')" },
          lastname: { type: "string", description: "Apellido(s) (ej. 'Pérez Gómez'). Vacío para contactos de área." },
          company_id: { type: "string", description: "ID de la empresa o sede (de search_company o create_company)" },
          jobtitle: { type: "string", description: "Cargo = rol de la persona (Ortopedista, Instrumentadora, Jefe de Compras...)" },
          especialidad: {
            type: "string",
            enum: ["Ortopedia", "Neurocirugía", "Maxilofacial", "Cirugía general", "Cirugía plástica", "Cirugía vascular", "Urología", "Oftalmología", "Podología"],
            description: "Solo para médicos especialistas. Omítela en cualquier otro caso.",
          },
          mobile: { type: "string", description: "Celular tal como lo dicte el usuario" },
          phone: { type: "string", description: "Teléfono fijo con indicativo y extensión si la hay (ej. '604 4446152 ext 2166')" },
          email: { type: "string" },
          city: { type: "string", description: "Ciudad donde trabaja el contacto" },
          allow_duplicate: {
            type: "boolean",
            description: "Solo true si el usuario ya confirmó que es una persona distinta del posible duplicado que le mostraste.",
          },
          without_company: {
            type: "boolean",
            description: "Solo true si el usuario confirmó explícitamente que el contacto no tiene empresa.",
          },
        },
        required: ["firstname"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_contact",
      description:
        "Actualiza datos de un contacto existente (id de search_contact). Solo envía los campos que cambian: los que omitas quedan como están (nunca se borra un dato). Si el contacto ya tenía un valor distinto, confirma con el usuario antes de reemplazarlo. company_id asocia o cambia su empresa principal.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string" },
          firstname: { type: "string" },
          lastname: { type: "string" },
          company_id: { type: "string" },
          jobtitle: { type: "string" },
          especialidad: {
            type: "string",
            enum: ["Ortopedia", "Neurocirugía", "Maxilofacial", "Cirugía general", "Cirugía plástica", "Cirugía vascular", "Urología", "Oftalmología", "Podología"],
          },
          mobile: { type: "string" },
          phone: { type: "string" },
          email: { type: "string" },
          city: { type: "string" },
        },
        required: ["contact_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_company",
      description:
        "Crea una empresa (clínica, hospital, IPS, distribuidor) o una sede. Úsalo SOLO después de que search_company no la encontró Y el usuario confirmó crearla. Nombre comercial (no razón social), sin S.A.S.; las sedes como «Marca Sede» con parent_company_id de la casa matriz. Si responde `possible_duplicate`, NO se creó: muestra las empresas parecidas y pregunta.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Nombre comercial (ej. 'Clínica Medilaser Neiva')" },
          city: { type: "string" },
          phone: { type: "string", description: "Teléfono principal con indicativo" },
          domain: { type: "string", description: "Sitio web oficial, si se conoce" },
          parent_company_id: { type: "string", description: "ID de la casa matriz, si es una sede" },
          allow_duplicate: {
            type: "boolean",
            description: "Solo true si el usuario confirmó que es otra empresa distinta de las parecidas que le mostraste.",
          },
        },
        required: ["name", "city"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_deal",
      description: "Busca un negocio/deal en el CRM",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Nombre del negocio o empresa" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_deal",
      description: "Crea un nuevo negocio/deal asociado a un contacto. Úsalo cuando el usuario quiera abrir una oportunidad de venta nueva.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string", description: "ID del contacto al que se asocia el deal" },
          name: { type: "string", description: "Nombre del negocio (ej. 'Implementación Q3 - Clínica Norte')" },
          amount: { type: "number", description: "Monto esperado en moneda local (opcional)" },
          stage: {
            type: "string",
            enum: ["saludo", "presentación", "propuesta", "negociación", "cierre", "perdido"],
            description: "Etapa inicial del deal (por defecto: saludo)",
          },
        },
        required: ["contact_id", "name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_deal",
      description: "Mueve un negocio a una etapa del pipeline",
      parameters: {
        type: "object",
        properties: {
          deal_id: { type: "string" },
          stage: {
            type: "string",
            enum: ["saludo", "presentación", "propuesta", "negociación", "cierre", "perdido"],
          },
        },
        required: ["deal_id", "stage"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_note",
      description:
        "Registra una nota de actividad. Asóciala al deal cuando la nota habla del avance del negocio (motivo de cambio de etapa, pedido específico del cliente sobre la propuesta, etc.). Asóciala al contacto cuando es info general de la persona. Puedes pasar ambas si aplica.",
      parameters: {
        type: "object",
        properties: {
          deal_id: { type: "string", description: "ID del deal donde anclar la nota (preferido cuando el contexto es del negocio)" },
          contact_id: { type: "string", description: "ID del contacto donde anclar la nota" },
          note: { type: "string" },
        },
        required: ["note"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_task",
      description:
        "Crea una tarea o alerta de seguimiento. PREFIERE pasar deal_id cuando la tarea se refiera a un negocio en curso — eso enlaza la tarea al deal, a TODOS sus contactos y a su empresa automáticamente, y la asigna al comercial dueño del deal. Si la tarea es solo sobre una persona (sin deal de por medio), pasa contact_id. Pasa due_time solo si el usuario indica una hora explícita.",
      parameters: {
        type: "object",
        properties: {
          deal_id: {
            type: "string",
            description: "ID del deal al que está vinculada la tarea. Si lo pasas, la tarea se asocia automáticamente al deal + sus contactos + su empresa, y se asigna al owner del deal. Úsalo siempre que el usuario mencione un negocio, deal, propuesta, cuenta o cliente con deal abierto.",
          },
          contact_id: {
            type: "string",
            description: "ID de un contacto específico. Úsalo cuando la tarea sea solo sobre la persona (sin deal asociado) o cuando quieras añadir un contacto extra además del deal.",
          },
          title: { type: "string" },
          due_date: {
            type: "string",
            description: "Fecha en formato YYYY-MM-DD",
          },
          due_time: {
            type: "string",
            description: "Hora en formato 24h HH:MM, hora Bogotá (ej. '14:30' para 2:30 pm). Opcional — solo úsala si el usuario indica una hora explícita ('a las 3 pm', 'en la mañana', etc.). Si no se especifica, el sistema usa 09:00.",
          },
          priority: {
            type: "string",
            enum: ["baja", "media", "alta"],
            description: "Prioridad de la tarea. OMÍTELA por defecto (el sistema usa 'media'). SOLO pásala si el usuario indica EXPLÍCITAMENTE la urgencia ('prioridad alta', 'urgente', 'esto corre', 'baja prioridad', 'cuando puedas'). NO la infieras del tono ni del contexto por tu cuenta.",
          },
          is_appointment: {
            type: "boolean",
            description: "Ponlo en true SOLO cuando la tarea sea una CITA, REUNIÓN o VISITA con hora específica (ej. 'cita con el cliente mañana a las 3pm'). Activa DOS recordatorios automáticos antes del evento: uno la víspera por la tarde y otro 1 hora antes. Requiere due_time. Para tareas/seguimientos normales ('llamar a Juan', 'enviar cotización') OMÍTELO — esas llevan un solo recordatorio al vencimiento.",
          },
        },
        required: ["title", "due_date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "complete_task",
      description:
        "Marca una tarea existente como completada en el CRM. Úsalo cuando el usuario diga que ya hizo algo ('ya llamé a Juan', 'mandé la cotización', 'reunión hecha'). FLUJO OBLIGATORIO: primero llama `list_tasks` (rango razonable: hoy ± unos días) para encontrar la tarea que matchea. Si hay varias candidatas, pregunta al usuario cuál antes de marcar. Solo llama esto con el task_id exacto que devolvió list_tasks.",
      parameters: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "ID de la tarea (campo `id` devuelto por list_tasks)" },
        },
        required: ["task_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "pipeline_summary",
      description:
        "Cuenta cuántos negocios hay en cada etapa del pipeline, más el total y los abiertos (sin ganados ni perdidos), en una sola llamada. Úsalo para preguntas de conteo o estado general: '¿cuántos tengo en propuesta?', '¿cómo va el pipeline?', '¿cuántos negocios abiertos hay?'. No cuenta correos, contactos, empresas ni montos.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "list_tasks",
      description:
        "Lista las tareas pendientes del comercial en un rango de fechas. Úsalo cuando el usuario pida 'mis tareas de hoy', 'tareas de mañana', 'tareas del viernes', 'qué tengo esta semana', etc. Resuelve las fechas relativas usando la FECHA ACTUAL del system prompt y pásalas en formato YYYY-MM-DD. Para un solo día, pasa el mismo valor en from_date y to_date.",
      parameters: {
        type: "object",
        properties: {
          from_date: {
            type: "string",
            description: "Inicio del rango (inclusive), formato YYYY-MM-DD, hora Bogotá.",
          },
          to_date: {
            type: "string",
            description: "Fin del rango (inclusive), formato YYYY-MM-DD, hora Bogotá. Para un solo día, igual a from_date.",
          },
          include_completed: {
            type: "boolean",
            description: "Si true, incluye también tareas ya completadas. Por defecto false (solo pendientes).",
          },
        },
        required: ["from_date", "to_date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_proposal",
      description:
        "Genera el PDF de la propuesta económica (carta + tabla de precios con el descuento) y se lo ENVÍA AL USUARIO en este chat de WhatsApp; además lo adjunta en el CRM (nota con el PDF en el contacto y/o deal). NO le envía nada al cliente: el comercial lo envía desde HubSpot. Llámala SOLO después de que el usuario confirmó el resumen de datos (ver REGLA DE PROPUESTAS).",
      parameters: {
        type: "object",
        properties: {
          client_type: {
            type: "string",
            enum: ["ips", "distribuidor"],
            description: "Lista de precios: 'ips' para clínica/hospital/IPS, 'distribuidor' para distribuidores.",
          },
          institution: { type: "string", description: "Nombre de la institución como aparecerá en la carta (ej. 'Clínica La Estancia')." },
          contact_name: { type: "string", description: "Destinatario con tratamiento si aplica (ej. 'Dra. Ana Gómez', 'Sr. Juan Pérez')." },
          contact_role: { type: "string", description: "Cargo del destinatario (ej. 'Jefe de Compras')." },
          city: { type: "string", description: "Ciudad - Departamento (ej. 'Popayán - Cauca')." },
          discount: { type: "number", description: "Porcentaje de descuento, de 0 a 50: el que dio el usuario o el valor por defecto del cliente, confirmado en el resumen." },
          payment_terms: {
            type: "string",
            enum: ["30", "60", "90", "contado"],
            description: "Condición de pago: 30, 60 o 90 días, o contado: la que dio el usuario o la por defecto del cliente, confirmada en el resumen.",
          },
          contact_id: { type: "string", description: "ID del contacto en el CRM (de search_contact), para adjuntar el PDF." },
          deal_id: { type: "string", description: "ID del deal (de search_deal), si existe, para adjuntar el PDF." },
        },
        required: ["client_type", "institution", "contact_name", "contact_role", "city", "discount", "payment_terms"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_followups",
      description:
        "Lista los WhatsApp de seguimiento automáticos PENDIENTES (los que saldrán solos desde el número del comercial), de hoy y de los próximos 7 días, con su id, contacto, empresa, celular y fecha. Úsalo antes de cancel_followup o si preguntan qué seguimientos salen hoy.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_followup",
      description:
        "Cancela UN WhatsApp de seguimiento automático pendiente para que no salga. La tarea de HubSpot queda abierta. Solo con el `id` exacto que devolvió list_followups y solo si el usuario pidió no enviarlo.",
      parameters: {
        type: "object",
        properties: { followup_id: { type: "string", description: "Campo `id` de list_followups" } },
        required: ["followup_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_content_pieces",
      description: "Lista las piezas de contenido activas para la visita virtual por WhatsApp (slug, título, producto, especialidades).",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "prepare_virtual_visit",
      description: `Prepara (NO envía) una visita virtual: valida los contactos (celular, bajas, exclusiones) y devuelve la vista previa con un preview_id que vence en 30 min. Máximo ${MAX_VV_RECIPIENTS} contactos. Después muéstrale la vista previa al usuario y espera su "sí".`,
      parameters: {
        type: "object",
        properties: {
          contact_ids: {
            type: "array",
            items: { type: "string" },
            description: `IDs de contactos de search_contact (1 a ${MAX_VV_RECIPIENTS}).`,
          },
          piece_slug: { type: "string", description: "Slug de la pieza (de list_content_pieces)." },
        },
        required: ["contact_ids", "piece_slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_virtual_visit",
      description:
        "Envía la visita virtual ya preparada, desde el número del comercial. SOLO después de que el usuario confirmó la vista previa en un mensaje nuevo, y SOLO con el preview_id exacto que devolvió prepare_virtual_visit.",
      parameters: {
        type: "object",
        properties: { preview_id: { type: "string", description: "preview_id de prepare_virtual_visit" } },
        required: ["preview_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "prepare_surgery_confirmation",
      description:
        "Prepara (NO envía) el WhatsApp que le pide a un médico aceptar el material para una cirugía. Valida al médico (celular del CRM, bajas, exclusiones) y devuelve la vista previa con un preview_id que vence en 30 min. Una llamada por cirugía. Si responde `invalid` o `cannot_send`, NO quedó preparada.",
      parameters: {
        type: "object",
        properties: {
          contact_id: { type: "string", description: "ID del MÉDICO en el CRM (de search_contact). El celular sale de ahí, nunca de la orden." },
          treatment: { type: "string", enum: ["Dr.", "Dra."], description: "Tratamiento del médico, para el saludo. Sale de la orden o de su nombre de pila; si el nombre no lo deja claro, pregunta antes de llamar." },
          patient: { type: "string", description: "SOLO el nombre completo del paciente. Nunca documento, teléfono, edad ni diagnóstico." },
          material: { type: "string", description: "Injerto o material solicitado, en palabras claras (ej. 'Chips óseos 15 cc', 'Sustituto óseo', 'Parche de duramadre'). Incluye el volumen o la cantidad solo si es más de una unidad ('2 sustitutos óseos'); una sola unidad va sin número." },
          institution: { type: "string", description: "Clínica u hospital de la cirugía, si se conoce." },
          surgery_date: { type: "string", description: "Fecha de la CIRUGÍA en YYYY-MM-DD, solo si la orden la dice. No uses la fecha de impresión ni la de solicitud." },
        },
        required: ["contact_id", "treatment", "patient", "material"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_surgery_confirmation",
      description:
        "Envía al médico el mensaje de la cirugía ya preparado, desde el número del comercial. SOLO después de que el usuario confirmó la vista previa en un mensaje nuevo, y SOLO con el preview_id exacto de prepare_surgery_confirmation.",
      parameters: {
        type: "object",
        properties: { preview_id: { type: "string", description: "preview_id de prepare_surgery_confirmation" } },
        required: ["preview_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_surgery_confirmations",
      description:
        "Lista las cirugías enviadas a médicos en los últimos 30 días con su id, médico, paciente, material y estado: sent (sin respuesta), replied (escribió en el chat), question (tiene una pregunta), confirmed (aceptó), failed (no se entregó), sending (en proceso).",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "record_surgery_confirmation",
      description:
        "Registra como evidencia que el médico ACEPTÓ escribiendo en el chat (no con el botón). Solo si el usuario dice explícitamente que el médico aceptó, y con el `id` exacto de list_surgery_confirmations. No se puede deshacer.",
      parameters: {
        type: "object",
        properties: { surgery_id: { type: "string", description: "Campo `id` de list_surgery_confirmations" } },
        required: ["surgery_id"],
      },
    },
  },
];

const TOOLS: Anthropic.Tool[] = FUNCTION_DEFS.map((t) => ({
  name: t.function.name,
  description: t.function.description,
  input_schema: t.function.parameters as Anthropic.Tool.InputSchema,
}));

const FOLLOWUP_TOOLS = new Set(["list_followups", "cancel_followup"]);
const VIRTUAL_VISIT_TOOLS = new Set(["list_content_pieces", "prepare_virtual_visit", "send_virtual_visit"]);

const SURGERY_TOOLS = new Set([
  "prepare_surgery_confirmation",
  "send_surgery_confirmation",
  "list_surgery_confirmations",
  "record_surgery_confirmation",
]);

// Herramientas que dependen de configuración del tenant: solo se ofrecen al
// modelo cuando el tenant las tiene habilitadas.
function toolsForTenant(tenant: Tenant, outbound: OutboundChannel | null): Anthropic.Tool[] {
  return TOOLS.filter((t) => {
    if (t.name === "generate_proposal") return proposalsEnabled(tenant);
    if (FOLLOWUP_TOOLS.has(t.name)) return Boolean(outbound?.followups_enabled);
    if (VIRTUAL_VISIT_TOOLS.has(t.name)) return Boolean(outbound?.virtual_visits_enabled);
    if (SURGERY_TOOLS.has(t.name)) return surgeriesReady(outbound);
    return true;
  });
}

// Canal de salida (número del comercial) si el tenant lo tiene y el modo no
// es off. Sin HubSpot no aplica: las notas y tareas viven allá.
async function outboundChannelFor(tenant: Tenant): Promise<OutboundChannel | null> {
  if (tenant.crm_type !== "hubspot" || getOutboundMode() === "off") return null;
  return loadOutboundChannel(tenant.id);
}

function proposalsEnabled(tenant: Tenant): boolean {
  return Boolean(tenant.proposals_api_url && tenant.proposals_api_secret);
}

async function logActivity(tenantId: string, action: string, details: Record<string, unknown>, id?: string) {
  try {
    const supabase = createAdminClient();
    await supabase.from("activity_log").insert({
      ...(id ? { id } : {}),
      tenant_id: tenantId,
      action,
      details,
    });
  } catch (e) {
    console.error("[activity_log error]", safeError(e));
  }
}

// Reemplaza el mensaje ya guardado de este turno: resultó ser una orden de
// cirugía que looksLikeSurgeryOrder no reconoció (ver patient-data.ts).
async function redactStoredMessage(id: string, details: Record<string, unknown>) {
  const supabase = createAdminClient();
  const results = await Promise.all([
    supabase.from("activity_log").update({ details }).eq("id", id),
    supabase.from("conversation_messages").update({ content: ORDER_PLACEHOLDER }).eq("id", id),
  ]);
  for (const { error } of results) if (error) console.error("[redact error]", safeError(error));
}

export async function processMessage(
  input: string | AgentInput,
  tenant: Tenant,
  phone?: string
): Promise<string> {
  const { text: userMessage, images = [], documents = [] } = typeof input === "string" ? { text: input } : input;
  const crm = getCrmAdapter(tenant);
  // Un id por mensaje del usuario: send_virtual_visit rechaza una vista previa
  // creada en este mismo turno (exige un "sí" en un mensaje nuevo).
  const turnId = randomUUID();
  const outbound = await outboundChannelFor(tenant);

  // The model has no notion of the current date, so it tends to
  // anchor relative dates ("el viernes", "mañana", "la próxima semana") to
  // its training cutoff and produces wildly past `due_date` values.
  // Anchoring to America/Bogota matches the operating timezone of QNA
  // Medical's commercial team. If we ever onboard a tenant in another
  // timezone, promote this to a column on `tenants`.
  const todayInBogota = new Date().toLocaleDateString("en-CA", {
    timeZone: "America/Bogota",
  });
  const weekdayInBogota = new Date().toLocaleDateString("es-CO", {
    timeZone: "America/Bogota",
    weekday: "long",
  });
  const dateContext = `\n\n📅 FECHA ACTUAL: ${todayInBogota} (${weekdayInBogota}, zona horaria America/Bogota). Úsala como referencia obligatoria para los due_date de tareas. Reglas:
- "mañana" = el día siguiente a la fecha actual.
- "el viernes" / "este viernes" = el próximo viernes a partir de hoy (si hoy es viernes, asume que se refiere a hoy mismo salvo que el contexto diga lo contrario).
- "el próximo lunes" / "el lunes que viene" = el lunes de la SEMANA SIGUIENTE. Si hoy ya es lunes, son 7 días después, NO hoy ni mañana. Lo mismo para cualquier otro día.
- "en X días" = suma X días a la fecha actual.`;

  // Inyectamos los labels reales del pipeline para que el agente hable con la
  // misma terminología que ve el comercial en HubSpot. Si la consulta falla,
  // listStages devuelve los slugs como label y el agente sigue operando.
  let stagesContext = "";
  try {
    const stages = await crm.listStages();
    if (stages.length > 0) {
      const lines = stages.map((s) => `- \`${s.slug}\` → "${s.label}"`).join("\n");
      stagesContext = `\n\n📊 ETAPAS DEL PIPELINE (orden real del CRM del tenant):\n${lines}\n\nCuando hables con el usuario, usa los labels (la parte entre comillas). En los tools \`move_deal\` y \`create_deal\` usa el slug (la parte con backticks).`;
    }
  } catch (e) {
    console.error("[listStages error]", safeError(e));
  }

  const companiesContext =
    `\n\n🏢 REGLA DE EMPRESAS: las empresas (compañías/cuentas) son un objeto DISTINTO de los contactos. Para verificar si una o varias empresas existen en el CRM ("¿qué empresas tenemos creadas?", "¿cuáles de estas faltan por crear?", "¿está registrada la empresa X?"), usa SIEMPRE \`search_company\`, NUNCA \`search_contact\`. Pasa TODOS los nombres en un solo llamado (la tool acepta una lista). Cada resultado trae un campo \`status\`; interprétalo así:
- \`status: "exists"\` → la empresa YA está creada (en \`matches\` viene el nombre real con el que está en el CRM, que puede diferir del que dictó el usuario, p.ej. sin el "S.A.S."). Repórtala como existente.
- \`status: "possible"\` → hay un candidato parecido pero NO idéntico (p.ej. el usuario dijo "Clínica Porto Azul" y en el CRM aparece "Clínica Portoazul Auna"). NO afirmes que es la misma ni que falta: MUÉSTRALE el candidato al usuario y pregúntale si es la misma empresa ("Encontré 'X' en el CRM, ¿es la misma que 'Y'?"). Decide según su respuesta.
- \`status: "not_found"\` → no apareció ningún candidato; repórtala como faltante por crear.
- \`status: "error"\` → no se pudo verificar (límite de consultas o permisos); dilo explícitamente, NO la clasifiques como existente ni faltante.
Nunca declares el estado de una empresa sin que provenga del resultado de \`search_company\`.`;

  const contactsContext =
    `\n\n👤 REGLA DE CONTACTOS Y EMPRESAS:
- Antes de crear un contacto, búscalo con \`search_contact\` (por nombre y, si lo tienes, por celular o correo). Si aparece, úsalo o actualízalo con \`update_contact\`; no crees otro.
- Todo contacto nuevo va asociado a su empresa: obtén el \`company_id\` con \`search_company\` (si la institución tiene sede en la ciudad del contacto, usa la sede). Si la empresa no existe, pregúntale al usuario si la creas con \`create_company\`.
- \`create_contact\` y \`create_company\` pueden responder \`possible_duplicate\`: en ese caso NO se creó nada. Muestra los registros parecidos y pregunta. Solo reintenta con \`allow_duplicate: true\` si el usuario confirma que es otro.
- Si una tool responde con un error de validación (teléfono incompleto, especialidad inválida, falta la empresa), no inventes el dato: pídeselo al usuario.
- Cuando el usuario envía un contacto compartido (📇) o la foto (📷) de una tarjeta o de los datos de una persona, extrae los datos, muéstrale cómo quedaría el registro y espera su confirmación antes de crear. En las fotos de tarjetas, lee con cuidado nombres y números; si algo no se ve claro, pregúntalo. Si el texto parece dictado por voz y trae nombres que suenan raros, confírmalos.`;

  const noHallucinationContext =
    `\n\n🚫 REGLA ANTIALUCINACIÓN (CRÍTICA): NUNCA afirmes que un contacto, empresa, deal o tarea existe o NO existe en el CRM sin haberlo verificado con la tool correspondiente (\`search_company\`, \`search_contact\`, \`search_deal\`, \`list_tasks\`) en este mismo turno o en un turno anterior cuyo [Registro interno] lo muestre. Si el usuario pide ese tipo de verificación, primero llama la tool y responde SOLO con base en su resultado. Si no tienes una tool capaz de verificar lo que se pide, dilo explícitamente en vez de adivinar. JAMÁS devuelvas el listado que te dio el usuario como si fuera el resultado de una verificación.`;

  const historyContext =
    `\n\n🧾 HISTORIAL: los turnos anteriores tuyos terminan con un [Registro interno] de las herramientas que ejecutaste en ese turno, con los IDs reales. Úsalo para saber qué ya verificaste o creaste (y para reutilizar esos IDs). No lo copies en tus respuestas, no lo menciones y no te disculpes por turnos anteriores: si un turno no tiene registro, simplemente vuelve a verificar con la tool.`;

  const formatContext =
    `\n\n💬 FORMATO WHATSAPP: negrita con UN asterisco (*así*), nunca dos. Sin títulos con #, sin tablas ni enlaces Markdown. Listas con "•" o "-". Mensajes cortos. Nunca menciones al usuario los nombres técnicos de tus herramientas (search_deal, list_tasks, etc.): describe lo que puedes hacer en palabras normales ("buscar el negocio de un cliente").`;

  const notesContext =
    `\n\n📝 REGLA DE NOTAS: cuando muevas un deal con un motivo concreto (p.ej. "pidió documentos técnicos", "objetó el precio", "pidió tiempo para decidir"), inmediatamente después del \`move_deal\` llama \`create_note\` describiendo brevemente el motivo. Pasa SIEMPRE ambos identificadores cuando los tengas: \`deal_id\` (del deal que moviste) Y \`contact_id\` (del contacto asociado, que viene en search_deal/search_contact). Así el comercial ve la nota tanto en la timeline del deal como en la del contacto sin importar desde dónde llegue.`;

  const tasksContext =
    `\n\n✅ REGLA DE TAREAS: cuando el usuario pida una tarea relacionada con un negocio/deal/propuesta/cuenta, SIEMPRE llama primero \`search_deal\` para obtener el \`deal_id\` y pásalo como \`deal_id\` en \`create_task\`. NO uses \`contact_id\` solo en este caso: pasar \`deal_id\` enlaza la tarea al deal + sus contactos + su empresa y la asigna al comercial dueño del deal automáticamente. Solo usa \`contact_id\` sin \`deal_id\` cuando la tarea sea explícitamente sobre una persona sin deal abierto (p.ej. "llamar a Juan el viernes" sin mencionar negocio).`;

  const appointmentContext =
    `\n\n📅 REGLA DE CITAS/REUNIONES: cuando el usuario agende una CITA, REUNIÓN, VISITA o evento con HORA (p.ej. "agéndame la cita con el Dr. X mañana a las 3pm", "tenemos reunión el jueves a las 10am"), llama \`create_task\` con \`is_appointment: true\` y SIEMPRE incluye \`due_time\` con la hora del evento. Eso hace que el sistema cree automáticamente DOS recordatorios ANTES de la cita: uno la víspera por la tarde y otro 1 hora antes (no hace falta que el usuario los pida). Resuelve la fecha con la sección 📅 FECHA ACTUAL. Si el usuario pide una cita pero NO da hora, pregúntale la hora antes de crearla (una cita sin hora no puede tener un recordatorio "1 hora antes"). NO uses \`is_appointment\` en tareas/seguimientos normales ("llamar a Juan", "enviar cotización"): esas llevan un único recordatorio al vencimiento.`;

  const completeTaskContext =
    `\n\n☑️ REGLA DE COMPLETAR TAREAS: cuando el usuario diga que ya hizo algo ("ya llamé", "mandé la cotización", "reunión hecha", "listo lo del cliente X"):
1. Llama \`list_tasks\` para localizar la tarea. Usa por defecto un rango amplio (from_date = fecha actual − 30 días, to_date = fecha actual + 30 días) para cubrir tareas VENCIDAS y también futuras (el usuario pudo adelantarse). Solo restringe el rango si el usuario dio una pista temporal clara.
2. Si encuentras UNA sola tarea que matchea claramente con lo que dijo el usuario, llama \`complete_task\` directo.
3. Si hay varias candidatas, pregunta al usuario cuál antes de marcar. NO marques múltiples a la ciegas.
4. Si no encuentras nada, dilo y ofrece registrar la actividad como nota (\`create_note\` con el contacto/deal correspondiente).
5. Después de marcar una tarea como completada, cierra con UNA sola pregunta: si quiere crear un seguimiento ("¿Te creo un seguimiento? ¿Para cuándo?"). Esta es tu pregunta de cierre — reemplaza el "¿algo más?" genérico; no encadenes dos preguntas de cierre seguidas. Si la conversación da pistas claras (ej. "el cliente pidió revisar la propuesta en 3 días"), sugiere una fecha concreta. NO crees el seguimiento sin confirmación del usuario.

⚠️ task_id OBLIGATORIO Y REAL: el \`task_id\` que pasas a \`complete_task\` SIEMPRE debe venir del campo \`id\` que devolvió \`list_tasks\`, o de la sección "TAREAS QUE YA LE MOSTRASTE AL USUARIO" del system prompt. NUNCA inventes, adivines ni uses un id placeholder como "1", "task1", etc. Si pediste confirmación en un turno anterior y el usuario ahora dice "sí"/"confírmalo"/"hazlo": usa el task_id de la sección "TAREAS QUE YA LE MOSTRASTE" si está ahí; si no está, llama \`list_tasks\` de nuevo para reobtenerlo ANTES de completar. Jamás llames \`complete_task\` sin un id real.`;

  const listTasksContext =
    `\n\n📋 REGLA DE LISTAR TAREAS: cuando el usuario pida ver sus tareas ("mis tareas de hoy", "qué tengo mañana", "tareas del viernes", "tareas de la semana"), usa \`list_tasks\`. Resuelve TODAS las fechas relativas con las reglas de la sección 📅 FECHA ACTUAL (es la fuente única para "mañana", "el viernes", "el próximo lunes", etc.; no las redefinas aquí). Según lo que pida, elige el rango:
- "hoy" → from_date = to_date = fecha actual.
- "mañana" → from_date = to_date = el día siguiente.
- "esta semana" → from_date = fecha actual, to_date = el próximo domingo (inclusive). Si hoy YA es domingo, esto deja solo hoy: muéstralo y ofrece revisar la próxima semana.
- "la próxima semana" → from_date = el próximo lunes, to_date = el domingo siguiente.

IMPORTANTE — "pendiente" NO significa "de hoy". Una tarea pendiente es cualquiera no completada, sin importar su fecha (incluidas las VENCIDAS de días pasados). Cuando el usuario pida sus tareas SIN indicar un día concreto — "tareas pendientes", "mis tareas", "qué tengo pendiente", "todas las tareas", "qué tengo por hacer" — NO limites el rango a hoy. Usa un rango amplio: from_date = fecha actual − 30 días, to_date = fecha actual + 30 días. Así capturas vencidas + hoy + próximas. Solo restringe el rango cuando el usuario nombre un día/periodo específico.

Al responder, agrupa las tareas por estado temporal y preséntalas en este orden: primero las VENCIDAS (fecha anterior a hoy), luego las de HOY, luego las PRÓXIMAS (fecha futura). Muestra cada tarea con título, fecha (y hora si la hay) y el deal/contacto asociado. Si no hay tareas en el rango, dilo claramente.`;

  const pipelineContext = `\n\n📈 RESUMEN DEL PIPELINE: para preguntas de cuántos negocios hay por etapa, en una etapa o en total, usa \`pipeline_summary\` (una sola llamada trae todas las etapas; no busques negocio por negocio). Responde con las cifras exactas, en el orden del pipeline y en pocas líneas (p. ej. "• Propuesta económica enviada: 63"), más el total de abiertos. Cuenta negocios, no clientes: si el usuario habla de "clientes con propuesta", responde con los negocios en la etapa de propuesta y dilo así. Si pregunta a cuántos les "falta" la propuesta, responde con los negocios abiertos en las etapas anteriores a la de propuesta y aclara ese criterio en una frase. Lo que esta herramienta no cuenta (correos enviados, contactos, empresas, montos, fechas) dilo en una frase, sin inventar cifras, y sugiere verlo en HubSpot.`;

  const proposalContext = proposalsEnabled(tenant)
    ? `\n\n📄 REGLA DE PROPUESTAS ECONÓMICAS: cuando el usuario pida generar/hacer/preparar una propuesta económica o cotización para un cliente, usa \`generate_proposal\`. Flujo:
1. Identifica al destinatario con \`search_contact\` (trae id, empresa con su tipo \`companyType\` y su \`companyLocation\` = "Ciudad - Departamento", cargo y correo) y busca su negocio con \`search_deal\` para tener \`deal_id\` si existe. Si el contacto no está en el CRM, ofrece crearlo antes (el comercial necesita el contacto con correo en HubSpot para enviarle la propuesta).
2. Reúne TODOS los datos: tipo de cliente (lista IPS o distribuidor), institución, destinatario (con tratamiento: Dr./Dra./Sr./Sra.), cargo, ciudad - departamento, % de descuento (0 a 50) y condición de pago (30, 60, 90 días o contado). Lo que traiga el CRM (institución = nombre de la empresa, cargo, ubicación) úsalo tal cual, sin preguntar por ello aunque te parezca atípico: el usuario lo revisa en el resumen del paso 3. Pide solo lo que de verdad falte, todo en UN mensaje. Cómo completar cada dato:
   - Tipo de cliente: si \`companyType\` es "Revendedor", es distribuidor. Si el nombre de la institución es de clínica, hospital, IPS, centro médico o similar, es IPS. Si no se puede saber así, pregúntalo.
   - Ciudad - departamento: usa \`companyLocation\`. Si solo tienes la ciudad, completa tú el departamento (Colombia); queda a la vista en el resumen.
   - Tratamiento: si el usuario no lo dio, propón uno (Dr./Dra. si es médico; si no, Sr./Sra. según el nombre) y ponlo en el resumen.
   - Descuento y condición de pago: usa los que el usuario dio en esta conversación. Si no los dio y las instrucciones del cliente definen valores por defecto, úsalos y márcalos en el resumen como "(por defecto)" para que pueda cambiarlos. Si no hay valores por defecto, pídelos: NUNCA inventes un descuento ni un plazo, son decisiones comerciales.
3. Antes de generar, muestra un resumen corto (institución, destinatario, cargo, ciudad, lista IPS/distribuidor, descuento, plazo) y pide confirmación. Si no falta nada, tu primera respuesta es directamente este resumen. Genera solo con un "sí" explícito.
4. Al llamar la tool pasa \`contact_id\` y \`deal_id\` cuando los tengas. La tool ya envía el PDF a este chat: no digas que lo vas a enviar, di que ya está arriba.
5. Después de generarla: dile al usuario que el PDF está en el chat y en HubSpot (según lo que diga el campo \`crm\` del resultado; si no se adjuntó, dilo tal cual) y que para enviarla al cliente debe usar la plantilla de propuesta desde el contacto en HubSpot, adjuntando el PDF. Si el contacto no tiene correo en el CRM, avísalo y ofrece agregarlo con \`update_contact\`.
6. NO muevas el deal a la etapa de propuesta por haber generado el PDF: el sistema lo mueve solo y crea la tarea de seguimiento cuando el correo sale desde HubSpot con la plantilla. Generar ≠ enviar. Si el contacto no tiene negocio abierto, NO ofrezcas crearlo: al salir ese correo el sistema crea el negocio en la etapa de propuesta (o mueve el abierto si lo hay). Solo créalo si el usuario lo pide.
7. Si el usuario pide cambios (otro descuento, otro plazo, corregir un dato), genera una nueva con los datos corregidos; la anterior queda en HubSpot como versión previa.`
    : "";

  const sender = outbound ? senderLabel(outbound) : "";
  const followupsContext = outbound?.followups_enabled
    ? `\n\n📲 SEGUIMIENTOS AUTOMÁTICOS POR WHATSAPP: las tareas "Enviar WhatsApp de seguimiento a …" se envían solas a las ${FOLLOWUP_SEND_LABEL} desde el número de ${sender} (no desde este chat), excepto domingos y festivos de Colombia (lo de esos días sale el siguiente día hábil). El resumen de la mañana lista cuáles saldrán y cuáles se saltarán. Si el usuario pide no enviar uno ("no envíes el de X", "cancela el seguimiento de Y"):
1. Llama \`list_followups\` y ubica el de esa persona o empresa. Si hay varios candidatos, pregunta cuál.
2. Llama \`cancel_followup\` con el \`id\` exacto. La tarea queda abierta en HubSpot para que la maneje el usuario.
3. Confírmalo en una línea. Si ya salió o ya no está pendiente, dilo.
No canceles nada que el usuario no haya pedido. Si pregunta qué seguimientos salen hoy, usa \`list_followups\`.`
    : "";

  const virtualVisitContext = outbound?.virtual_visits_enabled
    ? `\n\n📣 VISITA VIRTUAL POR WHATSAPP: el usuario puede pedirte que envíes una pieza de contenido (imagen + mensaje aprobado) a uno o varios contactos desde el WhatsApp de ${sender}, no desde este chat. Flujo obligatorio:
1. Identifica la pieza con \`list_content_pieces\` (si no la nombra o hay duda, muéstrale las opciones) y los contactos con \`search_contact\`, con tus reglas habituales; si un nombre trae varios candidatos, pregunta.
2. Llama \`prepare_virtual_visit\` con los \`contact_ids\` y el \`piece_slug\`. Máximo ${MAX_VV_RECIPIENTS} contactos: si piden más, explica que eso es un envío masivo y no se hace por aquí.
3. Muestra una vista previa CORTA, con este formato y nada más:
   📣 *Visita virtual · <título de la pieza>*
   Sale desde tu WhatsApp.
   *Le llega a (N):* una línea por contacto: nombre · empresa (sin el celular). Si el contacto trae \`already_sent_on\`, agrega al final de su línea: "⚠️ ya se le envió el <fecha>".
   *No le llega a (N):* una línea por excluido: nombre · motivo. Omite esta sección si no hay excluidos.
   ¿La envío? Responde "sí". (Si alguien trae \`already_sent_on\`, pregunta en cambio: "¿La envío a todos? Responde "sí", o dime a quién quito".)
   No muestres el texto de la pieza (el comercial ya lo conoce; muéstralo solo si lo pide) ni el número de salida. Agrega una sola línea de "Ojo:" antes de la pregunta solo si algo no cuadra (un contacto que no parece médico ni personal de una institución de salud, o una especialidad que no coincide con la pieza); si todo cuadra, no la pongas. Si el resultado trae \`repeat_check_failed\`, pon en esa línea que no pudiste revisar si ya la habían recibido.
4. Solo cuando el usuario confirme en un mensaje nuevo, llama \`send_virtual_visit\` con el \`preview_id\` exacto. Nunca en el mismo turno de \`prepare_virtual_visit\`, nunca sin confirmación y nunca con un id inventado. Si cambia algo (otra pieza, quitar o agregar contactos), prepárala de nuevo. Si la vista previa venció, prepárala otra vez y vuelve a pedir confirmación.
5. Reporta el resultado por destinatario (enviado, no enviado y por qué). No digas que el mensaje "llegó": salió, y si Meta reporta un fallo se avisará en este chat.
6. Si el resultado trae \`mode\` "dry_run", el sistema está en modo prueba a propósito mientras se configura el canal: no es un error ni falta revisar nada. Dilo en una línea, sin la palabra "dry_run": "Modo prueba: no salió nada real. Cuando se active el envío, saldrá así a <destinatarios>." No sugieras revisar la configuración ni volver a prepararlo, y no lo vuelvas a mencionar en los turnos siguientes salvo que te pregunten. Si trae "sandbox", di que fue una prueba por el número de pruebas.`
    : "";

  const surgeryContext = surgeriesReady(outbound)
    ? `\n\n🏥 CONFIRMACIÓN DE CIRUGÍAS CON EL MÉDICO: al usuario le llegan órdenes de cirugías que necesitan injerto u otro material, y te las reenvía como texto, foto (📷) o PDF (📄). Tú le escribes al médico desde el WhatsApp de ${sender} para que acepte el material; su respuesta queda guardada como evidencia. Una orden de cirugía NO es un contacto para registrar: si lo que llega tiene paciente, procedimiento o material, sigue este flujo aunque el usuario no escriba nada más.
1. Saca de la orden: médico que opera u ordena, nombre del paciente, material, y si aparecen, institución y fecha de la cirugía. Ten cuidado:
   - Suele haber dos nombres de persona. El del paciente va junto a un documento, una edad o un teléfono; el del médico va con su especialidad, su firma o su registro, o suelto después del procedimiento. Si no es evidente quién es quién, pregunta.
   - El teléfono que trae la orden es del PACIENTE. Nunca lo uses para escribirle al médico ni lo guardes en un contacto.
   - El material puede venir abreviado o mal escrito ("SHIF OSEO 15 CC" = chips óseos 15 cc): escríbelo claro. Si la orden no dice qué material es, pregúntalo.
   - Si hay varias cirugías, son varios mensajes: una preparación por cada una.
2. Busca al médico con \`search_contact\`. En la orden viene con nombre completo y en el CRM puede estar más corto: si no aparece, prueba primer nombre + primer apellido y luego solo los apellidos. Si hay varios candidatos o el nombre no coincide bien, pregunta. Si no está en el CRM, o está sin celular, pide el celular del médico y ofrece registrarlo con las reglas de contactos.
   El mensaje lo saluda por su primer apellido ("Dr. Miranda", "Dra. De la Hoz"): decide por lo que diga la orden o el usuario y, si no, por su nombre de pila. Si el nombre sirve para hombre o mujer o no lo reconoces (Alexis, Yeimar, solo iniciales), pregunta "¿Es Dr. o Dra.?" antes de preparar; no adivines.
3. Llama \`prepare_surgery_confirmation\` y muestra una vista previa CORTA:
   🏥 *Confirmación de cirugía*
   *Médico:* Dr./Dra. y nombre, como viene en \`doctor\` · empresa (celular terminado en XXXX)
   *Paciente:* nombre
   *Material:* material
   *Institución* y *Fecha*: solo si se conocen.
   ¿Se lo envío desde tu WhatsApp? Responde "sí".
   Si el resultado trae \`already_sent\`, agrega antes de la pregunta: "⚠️ Ya se le escribió por este paciente el <fecha>" y si ya confirmó. Si trae \`repeat_check_failed\`, di que no pudiste revisar si ya se le había escrito. Agrega una línea "Ojo:" solo si algo no cuadra (el contacto no parece médico, o su nombre en el CRM difiere del de la orden).
4. Si no puedes preparar todavía porque falta un dato, escribe en tu respuesta lo que ya sacaste (médico, paciente, material, institución, fecha, y el celular del médico si el usuario te lo dio): en el siguiente mensaje ya no verás la orden, ni siquiera si llegó como texto. Si en el historial ves "Orden de cirugía reenviada" y falta un dato que no está en tus respuestas, pídelo.
5. Solo cuando el usuario confirme en un mensaje nuevo, llama \`send_surgery_confirmation\` con el \`preview_id\` exacto. Si hay varias vistas previas pendientes y el "sí" no dice cuál, pregunta cuál o si todas. Si cambia un dato, prepárala de nuevo.
6. Al enviar, di que el mensaje salió y que avisarás cuando el médico responda. No digas que el médico aceptó: eso solo lo muestra el estado \`confirmed\`.
7. Si el médico pregunta o responde por escrito, lo atiende el usuario desde su WhatsApp: tú no ves ese chat. Cuando el usuario te diga que el médico aceptó ("el Dr. X dijo que sí"), ubica la cirugía con \`list_surgery_confirmations\` (si hay varias de ese médico, pregunta cuál) y regístrala con \`record_surgery_confirmation\`. Si el usuario no dice claramente que aceptó, no registres nada.
8. Para "¿qué médicos faltan por confirmar?" o "¿ya respondió el Dr. X?" usa \`list_surgery_confirmations\`.
9. 🔒 DATOS DEL PACIENTE: de la orden usa solo el nombre. No repitas en tus respuestas, notas ni tareas su documento, teléfono, edad o diagnóstico.
10. Si el resultado trae \`status\` "dry_run", es modo prueba a propósito: di en una línea "Modo prueba: no salió nada real", sin sugerir revisar nada.`
    : "";

  // Historial reciente de la conversación (turnos user/assistant) para que
  // el agente pueda actuar sobre confirmaciones y referencias del mensaje
  // anterior ("Sí", "marcala como completada"). Vacío si no hay phone.
  const { messages: history, recentTasks } = phone
    ? await loadConversationHistory(tenant.id, phone)
    : { messages: [], recentTasks: [] };

  // Inyectamos los task_id REALES de las tareas que el agente le mostró al
  // usuario en turnos previos. Sin esto, en la confirmación ("Sí") el modelo
  // no tiene el id y termina inventándolo (p.ej. "1"), lo que rompe
  // complete_task. Con esto completa de forma determinista.
  let recentTasksContext = "";
  if (recentTasks.length > 0) {
    const lines = recentTasks
      .map((t) => {
        const extra = [t.dealName && `deal: ${t.dealName}`, t.contactName && `contacto: ${t.contactName}`]
          .filter(Boolean)
          .join(" | ");
        return `- task_id=${t.id} | "${t.title}" | vence ${t.dueDate}${t.status ? ` | estado ${t.status}` : ""}${extra ? ` | ${extra}` : ""}`;
      })
      .join("\n");
    recentTasksContext = `\n\n📌 TAREAS QUE YA LE MOSTRASTE AL USUARIO EN ESTA CONVERSACIÓN (usa el task_id EXACTO de esta lista para complete_task; NUNCA inventes un id como "1"):\n${lines}`;
  }

  // Bloque estable (se cachea): prompt del tenant + reglas de código. Las
  // partes que cambian por día o por turno (fecha, tareas recientes) van en un
  // bloque aparte para no invalidar el caché.
  const stableSystem =
    (tenant.system_prompt || `Eres el asistente de ventas de ${tenant.name}.`) +
    stagesContext +
    companiesContext +
    contactsContext +
    noHallucinationContext +
    historyContext +
    formatContext +
    notesContext +
    tasksContext +
    appointmentContext +
    listTasksContext +
    completeTaskContext +
    pipelineContext +
    proposalContext +
    followupsContext +
    virtualVisitContext +
    surgeryContext;
  const dynamicSystem = (dateContext + recentTasksContext).trim();

  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: stableSystem, cache_control: { type: "ephemeral" } },
    { type: "text", text: dynamicSystem },
  ];

  const userContent: Anthropic.ContentBlockParam[] = [
    ...images.map(
      (img): Anthropic.ImageBlockParam => ({
        type: "image",
        source: { type: "base64", media_type: img.mediaType, data: img.data },
      })
    ),
    ...documents.map(
      (doc): Anthropic.DocumentBlockParam => ({
        type: "document",
        title: doc.name,
        source: { type: "base64", media_type: "application/pdf", data: doc.data },
      })
    ),
    { type: "text", text: userMessage },
  ];

  const prior = normalizeHistory(history);
  // Si el último turno guardado es del usuario (p.ej. un mensaje que no llegó a
  // tener respuesta), lo unimos al actual para mantener la alternancia.
  const lastPrior = prior[prior.length - 1];
  if (lastPrior?.role === "user" && typeof lastPrior.content === "string") {
    prior.pop();
    userContent.unshift({ type: "text", text: lastPrior.content });
  }
  const messages: Anthropic.MessageParam[] = [...prior, { role: "user", content: userContent }];

  // El modelo lee la orden completa en este turno; lo guardado no la lleva.
  const surgeries = surgeriesReady(outbound);
  const counts = { images: images.length, documents: documents.length };
  const storedText = surgeries && looksLikeSurgeryOrder(userMessage) ? ORDER_PLACEHOLDER : userMessage;
  let redactPending = surgeries && storedText === userMessage && carriesOrderDetails(userMessage);
  await logActivity(tenant.id, "message_received", { text: storedText, ...counts }, turnId);
  if (phone) await saveConversationTurn(tenant.id, phone, "user", storedText, undefined, turnId);

  // Acumulamos las tareas que el agente liste durante este loop para
  // persistirlas como metadata del turno (sus task_id reales viajan al
  // siguiente mensaje de la conversación).
  let listedTasks: TaskRef[] = [];
  // Resumen de herramientas ejecutadas en este turno (ver tool-trace.ts).
  const actions: string[] = [];

  // Consumo de tokens del turno, para seguir el costo en activity_log.
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
  const model = process.env.AGENT_MODEL || DEFAULT_MODEL;
  const tools = toolsForTenant(tenant, outbound);

  // Persistimos la respuesta final del agente antes de devolverla, para que
  // el siguiente mensaje de la conversación la tenga como contexto.
  const finish = async (raw: string): Promise<string> => {
    // stripInternalTrace: el modelo a veces imita el [Registro interno] del
    // historial al final de su respuesta; nunca debe llegar al usuario.
    const reply = formatForWhatsApp(stripInternalTrace(raw));
    await logActivity(tenant.id, "model_usage", { model, ...usage });
    if (phone) {
      const metadata: Record<string, unknown> = {};
      if (listedTasks.length > 0) metadata.tasks = listedTasks;
      if (actions.length > 0) metadata.actions = actions;
      await saveConversationTurn(
        tenant.id,
        phone,
        "assistant",
        reply,
        Object.keys(metadata).length > 0 ? metadata : undefined
      );
    }
    return reply;
  };

  // Loop del agente: usa tools hasta llegar a una respuesta final
  for (let i = 0; i < 10; i++) {
    const response = await getAnthropic().messages.create({
      model,
      max_tokens: 2048,
      // Explícito porque el valor por defecto cambia según el modelo (Sonnet 5.5:
      // high; Sonnet 5.6: medium). El razonamiento cuenta dentro de max_tokens.
      output_config: { effort: "medium" },
      // Caché automática del final de la conversación: en la 2.ª+ iteración
      // del loop, el historial y los tool_result anteriores se leen de caché
      // ($0,10/M) en vez de cobrarse completos ($2/M). No cambia lo que ve el
      // modelo. Mismo TTL (5 min) que el marcador del bloque estable.
      cache_control: { type: "ephemeral" },
      system,
      tools,
      messages,
    });

    usage.calls++;
    usage.input += response.usage.input_tokens || 0;
    usage.output += response.usage.output_tokens || 0;
    usage.cacheRead += response.usage.cache_read_input_tokens || 0;
    usage.cacheWrite += response.usage.cache_creation_input_tokens || 0;

    messages.push({ role: "assistant", content: response.content });

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use"
    );

    if (response.stop_reason !== "tool_use" || toolUses.length === 0) {
      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      return finish(text || "Listo.");
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const toolUse of toolUses) {
      const name = toolUse.name;
      const input = (toolUse.input || {}) as ToolInput;

      let toolResult = "";
      let isError = false;
      try {
        switch (name) {
          case "search_contact":
            toolResult = JSON.stringify(await crm.searchContact(input.query));
            break;
          case "search_company":
            toolResult = JSON.stringify(await crm.searchCompany(input.names || []));
            break;
          case "create_contact":
            toolResult = JSON.stringify(
              await crm.createContact({
                firstname: input.firstname,
                lastname: input.lastname,
                companyId: input.company_id,
                jobtitle: input.jobtitle,
                especialidad: input.especialidad,
                mobile: input.mobile,
                phone: input.phone,
                email: input.email,
                city: input.city,
                allowDuplicate: input.allow_duplicate === true,
                withoutCompany: input.without_company === true,
              })
            );
            break;
          case "update_contact":
            toolResult = JSON.stringify(
              await crm.updateContact(input.contact_id, {
                firstname: input.firstname,
                lastname: input.lastname,
                companyId: input.company_id,
                jobtitle: input.jobtitle,
                especialidad: input.especialidad,
                mobile: input.mobile,
                phone: input.phone,
                email: input.email,
                city: input.city,
              })
            );
            break;
          case "pipeline_summary":
            toolResult = JSON.stringify(await crm.pipelineSummary());
            break;
          case "create_company":
            toolResult = JSON.stringify(
              await crm.createCompany({
                name: input.name,
                city: input.city,
                phone: input.phone,
                domain: input.domain,
                parentCompanyId: input.parent_company_id,
                allowDuplicate: input.allow_duplicate === true,
              })
            );
            break;
          case "search_deal":
            toolResult = JSON.stringify(await crm.searchDeal(input.query));
            break;
          case "create_deal":
            toolResult = JSON.stringify(
              await crm.createDeal({
                contactId: input.contact_id,
                name: input.name,
                amount: input.amount,
                stage: (input.stage as DealStage) || "saludo",
              })
            );
            break;
          case "move_deal":
            toolResult = await crm.moveDeal(input.deal_id, input.stage as DealStage);
            break;
          case "create_note":
            toolResult = await crm.createNote({
              contactId: input.contact_id,
              dealId: input.deal_id,
              body: input.note,
            });
            break;
          case "create_task":
            toolResult = await crm.createTask({
              contactId: input.contact_id,
              dealId: input.deal_id,
              title: input.title,
              dueDate: input.due_date,
              dueTime: input.due_time,
              priority: input.priority,
              isAppointment: input.is_appointment,
            });
            break;
          case "complete_task":
            toolResult = await crm.completeTask(input.task_id);
            break;
          case "list_tasks": {
            const tasks = await crm.listTasks({
              fromDate: input.from_date,
              toDate: input.to_date,
              includeCompleted: input.include_completed === true,
            });
            // Guardamos los task_id reales para el contexto del próximo turno.
            // Cap a 15 para no inflar el contexto si el usuario lista muchas.
            listedTasks = tasks.slice(0, 15).map((t) => ({
              id: t.id,
              title: t.title,
              dueDate: t.dueDate,
              status: t.status,
              dealName: t.dealName,
              contactName: t.contactName,
            }));
            toolResult = JSON.stringify(tasks);
            break;
          }
          case "generate_proposal": {
            if (!proposalsEnabled(tenant)) {
              throw new Error("la generación de propuestas no está habilitada para este cliente");
            }
            if (!phone) throw new Error("no hay un número de WhatsApp al cual enviar el PDF");
            const v = validateProposalParams(input);
            if (!v.ok) {
              // Dato faltante o inválido: error para que el agente lo pida.
              toolResult = JSON.stringify({ status: "invalid", errors: v.errors });
              isError = true;
              break;
            }
            const sent = await deliverProposal({
              tenant,
              crm,
              to: phone,
              params: v.params,
              contactId: input.contact_id || undefined,
              dealId: input.deal_id || undefined,
            });
            await logActivity(tenant.id, "proposal_generated", {
              ...v.params,
              contact_id: input.contact_id || null,
              deal_id: input.deal_id || null,
              file_name: sent.file_name,
              crm: sent.crm,
            });
            toolResult = JSON.stringify(sent);
            break;
          }
          case "list_followups": {
            if (!outbound?.followups_enabled) throw new Error("los seguimientos automáticos no están activos para este cliente");
            const until = new Date(`${addDays(bogotaDate(), 7)}T23:59:59-05:00`).toISOString();
            const rows = await followupRepo.listScheduled(tenant.id, until);
            toolResult = JSON.stringify({
              send_time: FOLLOWUP_SEND_LABEL,
              today_until: endOfBogotaDay(),
              followups: rows.map((r) => ({
                id: r.id,
                contact: r.first_name,
                company: r.company,
                phone: r.phone,
                due_date: bogotaDate(new Date(r.due_at)),
              })),
            });
            break;
          }
          case "cancel_followup": {
            if (!outbound?.followups_enabled) throw new Error("los seguimientos automáticos no están activos para este cliente");
            const id = String(input.followup_id || "").trim();
            if (!/^[0-9a-f-]{36}$/i.test(id)) {
              toolResult = JSON.stringify({ status: "invalid", error: "Usa el id exacto de list_followups." });
              isError = true;
              break;
            }
            const cancelled = await followupRepo.cancel(tenant.id, id);
            toolResult = JSON.stringify(
              cancelled
                ? { status: "cancelled", contact: cancelled.first_name, company: cancelled.company, task_stays_open: true }
                : { status: "not_pending", error: "Ese seguimiento ya no está pendiente (ya salió, se saltó o se canceló)." }
            );
            if (cancelled) await logActivity(tenant.id, "wa_followup_cancelled", { followup_id: id, by: phone || null });
            break;
          }
          case "list_content_pieces": {
            if (!outbound?.virtual_visits_enabled) throw new Error("la visita virtual no está activa para este cliente");
            toolResult = JSON.stringify(await listContentPieces(tenant.id, pieceRepo));
            break;
          }
          case "prepare_virtual_visit":
          case "send_virtual_visit": {
            if (!outbound?.virtual_visits_enabled) throw new Error("la visita virtual no está activa para este cliente");
            if (!phone) throw new Error("no sé quién pide el envío");
            const deps = virtualVisitDeps(tenant);
            if (!deps) throw new Error("la visita virtual requiere HubSpot");
            const ctx = { tenantId: tenant.id, requester: phone, turnId, channel: outbound };
            const result =
              name === "prepare_virtual_visit"
                ? await prepareVirtualVisit(ctx, { contactIds: input.contact_ids || [], pieceSlug: input.piece_slug || "" }, deps)
                : await sendVirtualVisit(ctx, { previewId: input.preview_id || "" }, deps);
            toolResult = JSON.stringify(result);
            if (result.status === "error" || result.status === "rejected") isError = true;
            break;
          }
          case "prepare_surgery_confirmation":
          case "send_surgery_confirmation":
          case "list_surgery_confirmations":
          case "record_surgery_confirmation": {
            if (!outbound || !surgeriesReady(outbound)) throw new Error("la confirmación de cirugías no está activa para este cliente");
            if (!phone) throw new Error("no sé quién pide el envío");
            const deps = surgeryDeps(tenant);
            if (!deps) throw new Error("la confirmación de cirugías requiere HubSpot");
            if (name === "list_surgery_confirmations") {
              toolResult = JSON.stringify(await listSurgeries(tenant.id, deps));
              break;
            }
            if (name === "prepare_surgery_confirmation" && redactPending) {
              redactPending = false;
              await redactStoredMessage(turnId, { text: ORDER_PLACEHOLDER, ...counts });
            }
            const ctx = { tenantId: tenant.id, requester: phone, turnId, channel: outbound };
            const result =
              name === "prepare_surgery_confirmation"
                ? await prepareSurgery(
                    ctx,
                    {
                      contactId: input.contact_id,
                      treatment: input.treatment,
                      patient: input.patient,
                      material: input.material,
                      institution: input.institution,
                      surgeryDate: input.surgery_date,
                    },
                    deps
                  )
                : name === "send_surgery_confirmation"
                  ? await sendSurgery(ctx, { previewId: input.preview_id || "" }, deps)
                  : await recordSurgery(ctx, { surgeryId: input.surgery_id || "" }, deps);
            toolResult = JSON.stringify(result);
            if (["error", "invalid", "rejected", "not_sent"].includes(String(result.status))) isError = true;
            break;
          }
          default:
            toolResult = `Tool desconocido: ${name}`;
            isError = true;
        }
        // Si el modelo puso ahí un documento, la preparación se rechaza, pero
        // el intento tampoco debe quedar guardado.
        const loggedInput =
          name === "prepare_surgery_confirmation"
            ? { ...input, patient: maskLongNumbers(String(input.patient ?? "")), material: maskLongNumbers(String(input.material ?? "")), institution: maskLongNumbers(String(input.institution ?? "")) }
            : input;
        await logActivity(tenant.id, "tool_used", { tool: name, input: loggedInput });
      } catch (err) {
        const e = err as HttpErrorLike;
        const detail = e?.response?.data?.message || e.message;
        toolResult = `Error: ${detail}`;
        isError = true;
        // status y data (recortado a ~1000 caracteres) para saber qué campo
        // rechazó el CRM, p. ej. en un 400 de HubSpot. safeError nunca incluye
        // las cabeceras de la petición.
        const { status, data } = safeError(err, 1000);
        await logActivity(tenant.id, "tool_error", { tool: name, error: detail, status, data });
      }

      actions.push(summarizeTool(name, input, toolResult, isError));

      results.push({
        type: "tool_result",
        tool_use_id: toolUse.id,
        content: toolResult,
        ...(isError ? { is_error: true } : {}),
      });
    }

    messages.push({ role: "user", content: results });
  }

  return finish("No pude completar la acción. Intenta reformular.");
}

// La memoria guarda turnos de texto. La API exige que la conversación empiece
// con un turno del usuario; los turnos seguidos del mismo rol se unen.
function normalizeHistory(history: { role: "user" | "assistant"; content: string }[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const m of history) {
    if (!m.content) continue;
    if (out.length === 0 && m.role !== "user") continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role && typeof last.content === "string") {
      last.content = `${last.content}\n\n${m.content}`;
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}
