import crypto from "node:crypto";
import type { Bono } from "@prisma/client";
import { logger } from "../config/logger";
import { prisma } from "../db/prisma";
import { enviarDocumentoProactivo } from "../services/mensajeria";
import { notificarHumano } from "../services/notificaciones";
import { guardarEnHistorialDelCliente } from "../services/reservas";
import { formatoPesos } from "../services/texto";
import type { Tenant } from "../tenants/loader";
import { fechaCorta, itemDelCatalogo } from "../voucher/generar";
import { generarBonoPdf, leerBeneficiarios, unirNombres } from "./generar";

// Sin 0/O ni 1/I/L para que el código se pueda dictar sin confusiones.
const ALFABETO = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function codigoNuevo(): string {
  const bytes = crypto.randomBytes(6);
  return `RVB-${Array.from(bytes, (b) => ALFABETO[b % ALFABETO.length]).join("")}`;
}

/** Normaliza lo que escribe una persona: "rvb 7k3q9m", "RVB-7K3Q9M" → "RVB-7K3Q9M". */
export function normalizarCodigo(texto: string): string | null {
  const m = /RVB[\s-]*([2-9A-Z]{6})/i.exec(texto.toUpperCase());
  return m?.[1] ? `RVB-${m[1]}` : null;
}

function sumarMeses(d: Date, meses: number): Date {
  const r = new Date(d);
  r.setMonth(r.getMonth() + meses);
  return r;
}

function datosPago(tenant: Tenant): string {
  return tenant.config.bonos.datos_pago.trim() || tenant.config.reservas.datos_pago.trim();
}

/** Planes que se pueden regalar: precio fijo (por persona o por plan). El hospedaje por noche variable no. */
export function cotizarBono(tenant: Tenant, experienciaId: string, personas?: number) {
  const c = tenant.catalogo;
  const id = experienciaId.trim().toLowerCase();
  const porPersona = c.experiencias_por_persona.find((e) => e.id === id);
  if (porPersona) {
    const n = Math.max(1, personas ?? 1);
    return { ok: true as const, item: porPersona, personas: n, precio: porPersona.precio * n };
  }
  const plan = [...c.experiencias_dos_personas, ...c.hospedaje].find((e) => e.id === id);
  if (!plan) return { ok: false as const, motivo: "experiencia_no_existe" };
  if (typeof plan.personas !== "number" && plan.tipo === "noche") return { ok: false as const, motivo: "plan_no_regalable" };
  const n = typeof plan.personas === "number" ? plan.personas : 2;
  return { ok: true as const, item: plan, personas: n, precio: plan.precio };
}

export interface DatosBono {
  experiencia: string;
  personas?: number;
  beneficiarios: string[];
  de: string;
  mensaje: string;
  compradorNombre: string;
  telefono: string;
  conversacionId?: number;
}

export async function crearBono(tenant: Tenant, datos: DatosBono): Promise<Record<string, unknown>> {
  const cot = cotizarBono(tenant, datos.experiencia, datos.personas ?? datos.beneficiarios.length);
  if (!cot.ok) {
    return {
      creado: false,
      motivo: cot.motivo,
      detalle:
        cot.motivo === "plan_no_regalable"
          ? "Ese hospedaje tiene precio variable por noche y número de personas: pásale el caso al equipo (notificar_humano)."
          : "Esa experiencia no existe. Consulta el catálogo.",
    };
  }

  let bono: Bono | null = null;
  for (let intento = 0; intento < 5 && !bono; intento++) {
    try {
      bono = await prisma.bono.create({
        data: {
          tenantId: tenant.id,
          codigo: codigoNuevo(),
          conversacionId: datos.conversacionId ?? null,
          telefonoComprador: datos.telefono,
          compradorNombre: datos.compradorNombre,
          experienciaId: cot.item.id,
          experienciaNombre: cot.item.nombre,
          personas: cot.personas,
          beneficiarios: JSON.stringify(datos.beneficiarios),
          de: datos.de,
          mensaje: datos.mensaje,
          precio: cot.precio,
        },
      });
    } catch (error) {
      if (intento === 4) throw error; // choque de código improbable: se reintenta
    }
  }
  if (!bono) throw new Error("No se pudo crear el bono");

  const para = unirNombres(datos.beneficiarios);
  await notificarHumano(tenant, {
    motivo: "nuevo_bono_regalo",
    resumen: `Bono ${bono.codigo}: ${bono.experienciaNombre} para ${para}, ${formatoPesos(bono.precio)}.`,
    telefonoCliente: datos.telefono,
    textoWhatsapp: [
      `🎁 *Nuevo bono regalo ${bono.codigo}* (pendiente de pago)`,
      `Compra: ${datos.compradorNombre} (+${datos.telefono})`,
      `Plan: ${bono.experienciaNombre} · ${bono.personas} persona(s)`,
      `Para: ${para}`,
      `De: ${datos.de}`,
      `Valor: ${formatoPesos(bono.precio)} (pago completo)`,
      "",
      `Cuando veas el pago en tu cuenta responde *PAGADO ${bono.codigo}* y le envío el bono en PDF.`,
    ].join("\n"),
  });

  const pago = datosPago(tenant);
  return {
    creado: true,
    codigo: bono.codigo,
    plan: bono.experienciaNombre,
    personas: bono.personas,
    para,
    valor: formatoPesos(bono.precio),
    datos_pago: pago || null,
    indicacion: pago
      ? "Dale el valor y copia `datos_pago` tal cual. El bono se paga completo. Pídele que mande el comprobante por aquí: cuando el equipo lo verifique le llega el bono en PDF por este chat."
      : "No hay datos de pago configurados: dile que el equipo le escribe con las instrucciones de pago.",
  };
}

export interface ResultadoBono {
  ok: boolean;
  mensaje: string;
  pdf?: Buffer;
  archivo?: string;
}

/** El equipo confirma el pago ("PAGADO RVB-XXXXXX"): se activa la vigencia y se envía el PDF. */
export async function registrarPagoBono(tenant: Tenant, codigo: string): Promise<ResultadoBono> {
  const bono = await prisma.bono.findFirst({ where: { tenantId: tenant.id, codigo } });
  if (!bono) return { ok: false, mensaje: `No existe el bono ${codigo}.` };
  if (bono.estado === "USADO" || bono.estado === "ANULADO") {
    return { ok: false, mensaje: `El bono ${codigo} está ${bono.estado}; no se puede volver a emitir.` };
  }

  const ahora = new Date();
  const actualizado =
    bono.estado === "PAGADO"
      ? bono // reenvío: conserva fecha de pago y vigencia
      : await prisma.bono.update({
          where: { id: bono.id },
          data: { estado: "PAGADO", pagadoEn: ahora, venceEn: sumarMeses(ahora, tenant.config.bonos.vigencia_meses) },
        });

  const pdf = await generarBonoPdf(tenant, actualizado);
  const archivo = `Bono-regalo-${actualizado.codigo}.pdf`;
  const para = unirNombres(leerBeneficiarios(actualizado));
  const leyenda =
    `🎁 ¡Listo, ${actualizado.compradorNombre}! Recibimos tu pago. Aquí está el bono regalo para *${para}*: ` +
    `${actualizado.experienciaNombre} en ${tenant.config.nombre}, válido hasta el ${fechaCorta(actualizado.venceEn ?? ahora, tenant.config.zona_horaria)}. ` +
    "Para usarlo, solo tienen que escribirnos con el código del bono y agendamos su visita. 🌿";

  const envio = await enviarDocumentoProactivo(tenant, actualizado.telefonoComprador, pdf, archivo, leyenda);
  if (envio.ok) {
    await prisma.bono.update({ where: { id: actualizado.id }, data: { enviadoEn: new Date() } });
    await guardarEnHistorialDelCliente(tenant, actualizado.telefonoComprador, `${leyenda}\n[Se envió el bono en PDF: ${archivo}]`);
  } else {
    logger.warn({ tenant: tenant.id, bono: actualizado.codigo, error: envio.error }, "No se pudo enviar el bono");
  }

  const base = `Bono ${actualizado.codigo} pagado (${formatoPesos(actualizado.precio)}).`;
  return {
    ok: true,
    pdf,
    archivo,
    mensaje: envio.ok
      ? `${base} Ya se lo envié a ${actualizado.compradorNombre}; te dejo una copia.`
      : `${base} *No pude enviárselo* a +${actualizado.telefonoComprador}: ${envio.error ?? "error"}. Te dejo el PDF para que se lo reenvíes.`,
  };
}

export function describirBono(tenant: Tenant, bono: Bono): Record<string, unknown> {
  const zona = tenant.config.zona_horaria;
  const vencido = Boolean(bono.venceEn && bono.venceEn.getTime() < Date.now());
  const item = itemDelCatalogo(tenant, bono.experienciaId);
  return {
    codigo: bono.codigo,
    estado: bono.estado,
    vencido,
    valido: bono.estado === "PAGADO" && !vencido,
    plan: bono.experienciaNombre,
    incluye: typeof item?.incluye === "string" ? item.incluye : undefined,
    personas: bono.personas,
    para: unirNombres(leerBeneficiarios(bono)),
    de: bono.de,
    vence: bono.venceEn ? fechaCorta(bono.venceEn, zona) : null,
    usado: bono.usadoEn ? fechaCorta(bono.usadoEn, zona) : null,
  };
}

/** Texto para el dueño ("BONO RVB-XXXXXX"). */
export async function estadoBonoParaDueno(tenant: Tenant, codigo: string): Promise<string> {
  const bono = await prisma.bono.findFirst({ where: { tenantId: tenant.id, codigo } });
  if (!bono) return `No existe el bono ${codigo}.`;
  const d = describirBono(tenant, bono);
  const estado = d.valido
    ? "✅ VÁLIDO"
    : bono.estado === "USADO"
      ? `⛔ YA USADO (${String(d.usado)})`
      : d.vencido
        ? `⛔ VENCIDO (${String(d.vence)})`
        : bono.estado === "PENDIENTE_PAGO"
          ? "⏳ PENDIENTE DE PAGO"
          : `⛔ ${bono.estado}`;
  return [
    `🎁 *Bono ${bono.codigo}*: ${estado}`,
    `Plan: ${bono.experienciaNombre} · ${bono.personas} persona(s)`,
    `Para: ${String(d.para)} · De: ${bono.de}`,
    `Compró: ${bono.compradorNombre} (+${bono.telefonoComprador})`,
    d.vence ? `Vence: ${String(d.vence)}` : null,
    d.valido ? `\nCuando lo usen responde *USADO ${bono.codigo}*.` : null,
  ]
    .filter((l) => l !== null)
    .join("\n");
}

/** El equipo marca el bono como usado ("USADO RVB-XXXXXX"). */
export async function marcarBonoUsado(tenant: Tenant, codigo: string): Promise<string> {
  const bono = await prisma.bono.findFirst({ where: { tenantId: tenant.id, codigo } });
  if (!bono) return `No existe el bono ${codigo}.`;
  if (bono.estado === "USADO") return `El bono ${codigo} ya estaba marcado como usado (${fechaCorta(bono.usadoEn ?? new Date(), tenant.config.zona_horaria)}).`;
  if (bono.estado !== "PAGADO") return `El bono ${codigo} está ${bono.estado}; no se puede marcar como usado.`;
  const vencido = Boolean(bono.venceEn && bono.venceEn.getTime() < Date.now());
  await prisma.bono.update({ where: { id: bono.id }, data: { estado: "USADO", usadoEn: new Date() } });
  return `Bono ${codigo} marcado como usado ✅ (${bono.experienciaNombre}, ${unirNombres(leerBeneficiarios(bono))}).` + (vencido ? " Ojo: estaba vencido." : "");
}
