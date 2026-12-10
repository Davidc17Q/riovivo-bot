import type { Reserva } from "@prisma/client";
import { z } from "zod";
import { describirBono, normalizarCodigo } from "../bono/servicio";
import { prisma } from "../db/prisma";
import { formatoPesos } from "../services/texto";
import { localAUtc, parsearFechaLocal, sumarDias, textoLocal, utcALocal } from "../services/tiempo";
import type { Tenant } from "../tenants/loader";
import { leerAsistentes } from "../voucher/generar";
import { definirHerramienta } from "./definicion";

// Herramientas de solo lectura para el equipo del negocio (modo equipo).
// Las acciones (confirmar, registrar pagos, marcar bonos) siguen siendo comandos explícitos.

/** "lunes, 14 de diciembre de 2026": el modelo no debe calcular el día de la semana por su cuenta. */
function diaLegible(d: Date, zona: string): string {
  return new Intl.DateTimeFormat("es-CO", { timeZone: zona, dateStyle: "full" }).format(d);
}

function fichaReserva(tenant: Tenant, r: Reserva): Record<string, unknown> {
  const zona = tenant.config.zona_horaria;
  const total = r.totalEstimado ?? 0;
  const abonado = r.montoPagado ?? 0;
  const habitacion = r.habitacionId
    ? (tenant.catalogo.habitaciones.find((h) => h.id === r.habitacionId)?.nombre ?? r.habitacionId)
    : null;
  return {
    id: r.id,
    estado: r.estado,
    titular: r.nombre,
    telefono: `+${r.telefono}`,
    experiencia: r.experienciaNombre,
    personas: r.personas,
    asistentes: r.asistentes ? leerAsistentes(r).map((a) => (a.documento ? `${a.nombre} (${a.documento})` : a.nombre)) : undefined,
    dia_llegada: diaLegible(r.inicio, zona),
    llegada: textoLocal(r.inicio, zona),
    salida: textoLocal(r.fin, zona),
    noches: r.noches,
    sesion_spa: r.profInicio ? textoLocal(r.profInicio, zona) : r.noches > 0 ? "por coordinar" : undefined,
    habitacion,
    total: formatoPesos(total),
    deposito_pedido: r.depositoEstimado != null ? formatoPesos(r.depositoEstimado) : undefined,
    pago_registrado: r.montoPagado != null ? formatoPesos(abonado) : "sin registrar",
    saldo_por_cobrar: formatoPesos(Math.max(total - abonado, 0)),
    voucher_enviado: r.voucherEnviadoEn ? textoLocal(r.voucherEnviadoEn, zona) : "no",
    notas: r.notas ?? undefined,
  };
}

function rangoDias(tenant: Tenant, desde: string, hasta: string): { inicio: Date; fin: Date } {
  const zona = tenant.config.zona_horaria;
  return { inicio: localAUtc(desde, "00:00", zona), fin: localAUtc(sumarDias(hasta, 1), "00:00", zona) };
}

export const agendaEquipo = definirHerramienta({
  nombre: "agenda_del_dia",
  descripcion:
    "Lista las reservas (confirmadas y, si se pide, pendientes) de un día o rango de días: quién viene, a qué hora, qué plan, habitación, asistentes, cuánto pagó y cuánto falta por cobrar. Incluye estancias que ya estaban en curso ese día. Úsala para '¿quién viene hoy/mañana/el sábado?', '¿qué hay esta semana?', '¿cuánto hay por cobrar mañana?'.",
  esquema: z.object({
    desde: z.string().describe("Fecha 'YYYY-MM-DD' (hora local del negocio)."),
    hasta: z.string().optional().describe("Fecha final 'YYYY-MM-DD' (incluida). Si se omite, solo el día `desde`. Máximo 31 días."),
    incluir_pendientes: z.boolean().default(true).describe("Incluir solicitudes aún sin confirmar."),
  }),
  async ejecutar(ctx, { desde, hasta, incluir_pendientes }) {
    const d = parsearFechaLocal(desde);
    const h = parsearFechaLocal(hasta ?? desde);
    if (!d || !h) return { error: "Fecha inválida: usa YYYY-MM-DD." };
    if (h.fecha < d.fecha) return { error: "`hasta` es anterior a `desde`." };
    const hastaFecha = sumarDias(d.fecha, 30) < h.fecha ? sumarDias(d.fecha, 30) : h.fecha;
    const { inicio, fin } = rangoDias(ctx.tenant, d.fecha, hastaFecha);

    const reservas = await prisma.reserva.findMany({
      where: {
        tenantId: ctx.tenant.id,
        estado: { in: incluir_pendientes ? ["CONFIRMADA", "PENDIENTE"] : ["CONFIRMADA"] },
        inicio: { lt: fin },
        fin: { gt: inicio },
      },
      orderBy: [{ inicio: "asc" }],
      take: 100,
    });
    const fichas = reservas.map((r) => fichaReserva(ctx.tenant, r));
    const confirmadas = reservas.filter((r) => r.estado === "CONFIRMADA");
    const porCobrar = confirmadas.reduce((s, r) => s + Math.max((r.totalEstimado ?? 0) - (r.montoPagado ?? 0), 0), 0);
    return {
      desde: d.fecha,
      desde_legible: diaLegible(localAUtc(d.fecha, "12:00", ctx.tenant.config.zona_horaria), ctx.tenant.config.zona_horaria),
      hasta: hastaFecha,
      hasta_legible: diaLegible(localAUtc(hastaFecha, "12:00", ctx.tenant.config.zona_horaria), ctx.tenant.config.zona_horaria),
      total_reservas: reservas.length,
      confirmadas: confirmadas.length,
      pendientes: reservas.length - confirmadas.length,
      personas_confirmadas: confirmadas.reduce((s, r) => s + r.personas, 0),
      saldo_por_cobrar_confirmadas: formatoPesos(porCobrar),
      reservas: fichas,
    };
  },
});

export const buscarReservasEquipo = definirHerramienta({
  nombre: "buscar_reservas",
  descripcion:
    "Busca reservas por número de solicitud (p. ej. '12' o '#12'), nombre del titular (o parte) o teléfono. Devuelve las más recientes primero, en cualquier estado, con pagos y saldo.",
  esquema: z.object({ texto: z.string().min(1).max(80).describe("Número, nombre o teléfono a buscar.") }),
  async ejecutar(ctx, { texto }) {
    const limpio = texto.trim().replace(/^#/, "");
    const digitos = limpio.replace(/\D/g, "");
    const condiciones: object[] = [{ nombre: { contains: limpio, mode: "insensitive" } }];
    if (/^\d{1,6}$/.test(limpio)) condiciones.push({ id: Number(limpio) });
    if (digitos.length >= 7) condiciones.push({ telefono: { contains: digitos.slice(-10) } });
    const reservas = await prisma.reserva.findMany({
      where: { tenantId: ctx.tenant.id, OR: condiciones },
      orderBy: { inicio: "desc" },
      take: 10,
    });
    if (reservas.length === 0) return { encontradas: 0, detalle: "No hay reservas que coincidan." };
    return { encontradas: reservas.length, reservas: reservas.map((r) => fichaReserva(ctx.tenant, r)) };
  },
});

export const pendientesEquipo = definirHerramienta({
  nombre: "pendientes_del_equipo",
  descripcion:
    "Lo que el equipo tiene por hacer: solicitudes de reserva sin confirmar, reservas confirmadas sin pago registrado (o sin voucher enviado) y bonos regalo esperando pago. Úsala para '¿qué hay pendiente?', '¿qué pagos faltan por verificar?'.",
  esquema: z.object({}),
  async ejecutar(ctx) {
    const ahora = new Date();
    const futuras = { tenantId: ctx.tenant.id, fin: { gte: ahora } };
    const [porConfirmar, sinPago, bonos] = await Promise.all([
      prisma.reserva.findMany({ where: { ...futuras, estado: "PENDIENTE" }, orderBy: { inicio: "asc" }, take: 30 }),
      prisma.reserva.findMany({
        where: { ...futuras, estado: "CONFIRMADA", OR: [{ montoPagado: null }, { voucherEnviadoEn: null }] },
        orderBy: { inicio: "asc" },
        take: 30,
      }),
      prisma.bono.findMany({ where: { tenantId: ctx.tenant.id, estado: "PENDIENTE_PAGO" }, orderBy: { creadoEn: "asc" }, take: 30 }),
    ]);
    const zona = ctx.tenant.config.zona_horaria;
    return {
      solicitudes_por_confirmar: porConfirmar.map((r) => fichaReserva(ctx.tenant, r)),
      confirmadas_sin_pago_o_voucher: sinPago.map((r) => fichaReserva(ctx.tenant, r)),
      bonos_esperando_pago: bonos.map((b) => ({
        codigo: b.codigo,
        plan: b.experienciaNombre,
        comprador: b.compradorNombre,
        telefono: `+${b.telefonoComprador}`,
        valor: formatoPesos(b.precio),
        creado: utcALocal(b.creadoEn, zona).fecha,
      })),
    };
  },
});

export const revisarBonoEquipo = definirHerramienta({
  nombre: "revisar_bono",
  descripcion:
    "Revisa un bono regalo por su código (RVB-XXXXXX): si es válido, está vencido, usado o sin pagar, plan, para quién, quién lo compró y cuándo vence.",
  esquema: z.object({ codigo: z.string().min(6).max(30) }),
  async ejecutar(ctx, { codigo }) {
    const normalizado = normalizarCodigo(codigo);
    if (!normalizado) return { encontrado: false, detalle: "Formato de código inválido (RVB-XXXXXX)." };
    const bono = await prisma.bono.findFirst({ where: { tenantId: ctx.tenant.id, codigo: normalizado } });
    if (!bono) return { encontrado: false, codigo: normalizado, detalle: "No existe un bono con ese código." };
    const zona = ctx.tenant.config.zona_horaria;
    return {
      encontrado: true,
      ...describirBono(ctx.tenant, bono),
      comprador: bono.compradorNombre,
      telefono_comprador: `+${bono.telefonoComprador}`,
      valor: formatoPesos(bono.precio),
      pagado: bono.pagadoEn ? textoLocal(bono.pagadoEn, zona) : "no",
    };
  },
});
