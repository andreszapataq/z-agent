import { test } from "node:test";
import assert from "node:assert/strict";
import { carriesOrderDetails, looksLikeSurgeryOrder, maskLongNumbers } from "../lib/patient-data";

// Datos ficticios.
test("orden de cirugía: se reconoce con documento o teléfono y palabras clínicas", () => {
  assert.ok(looksLikeSurgeryOrder("LUCIA FICTICIA ROJAS 10000001\n3000000077 EXPLORACIÓN Y DESCOMPRESIÓN DEL CANAL RAQUIDEO\nSHIF OSEO 15 CC"));
  assert.ok(looksLikeSurgeryOrder("Paciente: Rosa Inventada, CC 10.000.003, sustituto óseo"));
});

test("orden de cirugía: los mensajes comerciales normales se conservan", () => {
  for (const t of [
    "Registra al Dr. Ramiro Quintero, jefe de cirugía de la Clínica Ficticia, cel 3000000021",
    "Contacto de Diodiagnóstico Demo, osteosintesis@demo.test, 300 000 0022",
    "📇 Contacto compartido:\nNombre: Ana Demo\nCargo: Coordinadora de pacientes\nTeléfono: +57 300 0000023",
    "El Dr. Quintero usó DBM en un paciente de artrodesis y le fue muy bien",
    "sí",
  ]) assert.equal(looksLikeSurgeryOrder(t), false, t);
});

test("segunda red: borra lo que trae números o es largo, no una corrección corta", () => {
  assert.ok(carriesOrderDetails("Lucía Ficticia 10000001, chips 15 cc, Dr. Quintero"));
  assert.equal(carriesOrderDetails("cambia el material a 10 cc"), false);
});

test("los documentos y teléfonos se ocultan; las cantidades no", () => {
  assert.equal(maskLongNumbers("OM 10.000.003 - chips 15 cc.pdf"), "OM ••• - chips 15 cc.pdf");
});
