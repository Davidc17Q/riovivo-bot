import { logger } from "../config/logger";
import { prisma } from "../db/prisma";
import { enviarDocumentoProactivo } from "../services/mensajeria";
import { guardarEnHistorialDelCliente, type ResultadoCambio } from "../services/reservas";
import { formatoPesos } from "../services/texto";
import type { Tenant } from "../tenants/loader";
import { codigoVoucher, generarVoucherPdf } from "./generar";

function nombreArchivo(tenant: Tenant, reservaId: number): string {
  const negocio = tenant.config.nombre.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-");
  return `Voucher-${negocio}-${codigoVoucher({ id: reservaId })}.pdf`;
}

/**
 * El equipo registra el pago (comando "PAGADO 12" o "PAGADO 12 150000") y el cliente
 * recibe su voucher en PDF. `monto` es el total abonado; si se omite, el depósito.
 * Al dueño le llega una copia para que pueda reenviarla si WhatsApp no deja enviarla.
 */
export async function registrarPagoYEnviarVoucher(
  tenant: Tenant,
  reservaId: number,
  monto?: number,
): Promise<ResultadoCambio & { pdf?: Buffer; archivo?: string }> {
  const reserva = await prisma.reserva.findFirst({ where: { id: reservaId, tenantId: tenant.id } });
  if (!reserva) return { ok: false, mensaje: `No existe la solicitud #${reservaId}.` };
  if (reserva.estado === "PENDIENTE") {
    return { ok: false, mensaje: `La solicitud #${reservaId} sigue pendiente. Primero responde *CONFIRMAR ${reservaId}*.` };
  }
  if (reserva.estado !== "CONFIRMADA") {
    return { ok: false, mensaje: `La solicitud #${reservaId} está ${reserva.estado}; no se le puede registrar un pago.` };
  }

  const abonado = monto ?? reserva.depositoEstimado ?? 0;
  if (abonado <= 0) return { ok: false, mensaje: `Indica el valor abonado, por ejemplo *PAGADO ${reservaId} 150000*.` };
  const total = reserva.totalEstimado ?? 0;
  if (total > 0 && abonado > total) {
    return { ok: false, mensaje: `El abono (${formatoPesos(abonado)}) supera el valor del plan (${formatoPesos(total)}). Revisa el valor.` };
  }

  const actualizada = await prisma.reserva.update({
    where: { id: reserva.id },
    data: { montoPagado: abonado, pagadoEn: new Date() },
  });

  const pdf = await generarVoucherPdf(tenant, actualizada);
  const archivo = nombreArchivo(tenant, reserva.id);
  const saldo = Math.max(total - abonado, 0);
  const leyenda =
    `🌿 ¡Hola ${reserva.nombre}! Recibimos tu abono de *${formatoPesos(abonado)}*. ` +
    `Aquí está tu voucher de *${reserva.experienciaNombre}* en ${tenant.config.nombre}.` +
    (saldo > 0 ? ` El saldo de *${formatoPesos(saldo)}* lo pagas el día de tu visita.` : " Tu plan quedó pagado en su totalidad.") +
    " ¡Te esperamos!";

  const envio = await enviarDocumentoProactivo(tenant, reserva.telefono, pdf, archivo, leyenda);
  if (envio.ok) {
    await prisma.reserva.update({ where: { id: reserva.id }, data: { voucherEnviadoEn: new Date() } });
    await guardarEnHistorialDelCliente(tenant, reserva.telefono, `${leyenda}\n[Se envió el voucher en PDF: ${archivo}]`);
  } else {
    logger.warn({ tenant: tenant.id, reserva: reserva.id, error: envio.error }, "No se pudo enviar el voucher al cliente");
  }

  const base = `Pago de la solicitud #${reserva.id} registrado: ${formatoPesos(abonado)}` + (saldo > 0 ? `, saldo ${formatoPesos(saldo)}.` : ", plan pagado.");
  return {
    ok: true,
    clienteAvisado: envio.ok,
    pdf,
    archivo,
    mensaje: envio.ok
      ? `${base} Ya le envié el voucher al cliente; te dejo una copia.`
      : `${base} *No pude enviarle el voucher al cliente* (+${reserva.telefono}): ${envio.error ?? "error"}. Te dejo el PDF para que se lo reenvíes.`,
  };
}
