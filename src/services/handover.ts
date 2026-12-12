import type { Conversacion } from "@prisma/client";
import { prisma } from "../db/prisma";
import type { Tenant } from "../tenants/loader";

// Handover: la recepción toma un chat desde el panel y Vivi se calla ahí.
// El control vence solo (controlHumanoHasta) para que ningún cliente quede
// sin respuesta si alguien olvida devolver el chat.

export function enControlHumano(c: Pick<Conversacion, "controlHumanoHasta">, ahora = new Date()): boolean {
  return Boolean(c.controlHumanoHasta && c.controlHumanoHasta.getTime() > ahora.getTime());
}

export function vencimientoControl(tenant: Tenant, desde = new Date()): Date {
  return new Date(desde.getTime() + tenant.config.panel.pausa_horas * 60 * 60 * 1000);
}

/** Relee el estado: el panel puede tomar el chat mientras Vivi está pensando. */
export async function conversacionEnControlHumano(conversacionId: number): Promise<boolean> {
  const c = await prisma.conversacion.findUnique({ where: { id: conversacionId }, select: { controlHumanoHasta: true } });
  return c ? enControlHumano(c) : false;
}
