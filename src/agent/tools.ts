import type Anthropic from "@anthropic-ai/sdk";
import { consultarBono } from "../tools/consultarBono";
import { consultarCatalogo } from "../tools/consultarCatalogo";
import { consultarDatosPago } from "../tools/consultarDatosPago";
import { consultarDisponibilidad } from "../tools/consultarDisponibilidad";
import { crearBonoRegalo } from "../tools/crearBonoRegalo";
import { crearSolicitudReserva } from "../tools/crearSolicitudReserva";
import type { Herramienta } from "../tools/definicion";
import { agendaEquipo, buscarReservasEquipo, pendientesEquipo, revisarBonoEquipo } from "../tools/equipo";
import { guardarDatosCliente } from "../tools/guardarDatosCliente";
import { notificarHumano } from "../tools/notificarHumano";
import { programarRecordatorio } from "../tools/programarRecordatorio";

// El orden es fijo: cambiarlo invalida la caché de prompts de Anthropic.
const HERRAMIENTAS: Herramienta[] = [
  consultarCatalogo,
  consultarDisponibilidad,
  crearSolicitudReserva,
  notificarHumano,
  programarRecordatorio,
  guardarDatosCliente,
  consultarDatosPago,
  crearBonoRegalo,
  consultarBono,
];

// Modo equipo: consultas internas de solo lectura (las acciones son comandos explícitos).
const HERRAMIENTAS_EQUIPO: Herramienta[] = [
  consultarCatalogo,
  consultarDisponibilidad,
  agendaEquipo,
  buscarReservasEquipo,
  pendientesEquipo,
  revisarBonoEquipo,
];

export type ModoAgente = "cliente" | "equipo";

const POR_MODO: Record<ModoAgente, Herramienta[]> = { cliente: HERRAMIENTAS, equipo: HERRAMIENTAS_EQUIPO };
const DEFINICIONES: Record<ModoAgente, Anthropic.Tool[]> = {
  cliente: HERRAMIENTAS.map((h) => h.definicion),
  equipo: HERRAMIENTAS_EQUIPO.map((h) => h.definicion),
};

export function definicionesTools(modo: ModoAgente = "cliente"): Anthropic.Tool[] {
  return DEFINICIONES[modo];
}

/** Solo se ejecutan herramientas del modo actual: el cliente nunca alcanza las del equipo. */
export function buscarHerramienta(nombre: string, modo: ModoAgente = "cliente"): Herramienta | undefined {
  return POR_MODO[modo].find((h) => h.nombre === nombre);
}
