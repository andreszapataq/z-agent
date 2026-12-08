// ============================================================
// Mensaje para abrir la ventana de 24 h (sin pasar por el modelo)
// ============================================================
// El resumen diario es texto libre: solo llega si el destinatario escribió en
// las últimas 24 h. Un atajo del celular puede mandar esta palabra clave cada
// mañana para abrir la ventana. El webhook la reconoce, la registra y no la
// contesta: no llama al modelo, no se guarda en la memoria de la conversación
// y no cuesta nada. Solo cuenta si el mensaje es exactamente la palabra clave
// (sin importar mayúsculas ni espacios alrededor); "#ventana abierta?" va al
// agente como cualquier otro texto.

import type { WhatsAppInboundMessage } from "./inbound";

export const KEEPALIVE_KEYWORD = "#ventana";

export function isKeepAliveMessage(message: WhatsAppInboundMessage): boolean {
  if (message.type && message.type !== "text") return false;
  const body = message.text?.body;
  return typeof body === "string" && body.trim().toLowerCase() === KEEPALIVE_KEYWORD;
}
