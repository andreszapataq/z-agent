// ============================================================
// Datos de pacientes que no se guardan
// ============================================================
// Las órdenes de cirugía que el comercial reenvía como texto traen documento,
// teléfono y diagnóstico del paciente. El modelo necesita leerlas en ese turno,
// pero ni activity_log ni la memoria de conversación deben conservarlas: se
// guarda esta marca en su lugar, igual que de una foto solo queda que llegó.
// Lo necesario para seguir (médico, paciente, material) está en la respuesta
// del agente (ver surgeryContext en agent.ts).

export const ORDER_PLACEHOLDER = "🏥 Orden de cirugía reenviada (el texto no se guarda porque trae datos del paciente)";

// Seis o más dígitos (con o sin puntos, guiones o espacios): documento o teléfono.
const LONG_NUMBER = /\d(?:[\s.\-]?\d){5,}/;
const LONG_NUMBERS = new RegExp(LONG_NUMBER.source, "g");

export function hasLongNumber(text: string): boolean {
  return LONG_NUMBER.test(text);
}

export function maskLongNumbers(text: string): string {
  return text.replace(LONG_NUMBERS, "•••");
}

// Palabras de una orden, no de una charla comercial: "cirugía" a secas no está
// porque aparece al registrar contactos ("jefe de cirugía, cel 310…").
const ORDER_WORDS = new RegExp(
  "\\b(?:pacientes?|historia clinica|diagnosticos?|cedula|via abierta|via percutanea|exploracion|descompresion|artrodesis|" +
    "laminectomia|discectomia|foraminotomia|corpectomia|craneotomia|craneoplastia|duroplastia|reseccion|osteotomia|" +
    "artroplastia|reduccion abierta|procedimientos? quirurgicos?)\\b"
);

// Orden reconocible antes de llamar al modelo: un documento o teléfono junto a
// palabras clínicas. Un contacto compartido (📇) nunca lo es.
export function looksLikeSurgeryOrder(text: string): boolean {
  if (text.startsWith("📇") || !hasLongNumber(text)) return false;
  return ORDER_WORDS.test(text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase());
}

// Segunda red, cuando el agente ya la trató como cirugía: el mensaje que la
// originó se borra aunque no tuviera las palabras de arriba. Los mensajes
// cortos sin números ("cambia el material a 10 cc") se conservan.
export function carriesOrderDetails(text: string): boolean {
  return hasLongNumber(text) || text.length > 200;
}
