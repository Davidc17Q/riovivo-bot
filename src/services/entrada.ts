import Anthropic from "@anthropic-ai/sdk";
import { ejecutarAgente, resumirConversacion } from "../agent/agente";
import { logger, ocultarTelefono } from "../config/logger";
import type { Tenant } from "../tenants/loader";
import { enviarTexto } from "../whatsapp/cliente";
import {
  construirHistorial,
  guardarMensajeEntrante,
  guardarRespuesta,
  obtenerOCrearConversacion,
  resumirSiHaceFalta,
} from "./memoria";
import { cambiarEstadoReserva } from "./reservas";
import { type AudioEntrante, transcribirNotaDeVoz } from "./transcripcion";
import { registrarPagoYEnviarVoucher } from "../voucher/enviar";
import { estadoBonoParaDueno, marcarBonoUsado, normalizarCodigo, registrarPagoBono } from "../bono/servicio";
import { enviarDocumento } from "../whatsapp/cliente";
import { normalizarTelefono } from "./texto";
import { conversacionEnControlHumano, enControlHumano } from "./handover";
import { prisma } from "../db/prisma";
import { notificarPanel } from "../panel/push";

export const MENSAJE_FALLBACK = "¡Hola! Dame un momentico y ya te ayudo 🙏";
export const MENSAJE_SOLO_TEXTO =
  "¡Hola! Por ahora solo puedo leer mensajes de texto 🙈 ¿Me cuentas por escrito en qué te puedo ayudar?";
export const MENSAJE_SIN_ADJUNTOS =
  "¡Hola! Por ahora no puedo ver fotos ni archivos 🙈 ¿Me lo cuentas por escrito o en una nota de voz?";
export const MENSAJE_AUDIO_NO_ENTENDIDO =
  "Uy, no alcancé a escuchar bien tu nota de voz 🙈 ¿Me la repites o me lo escribes, porfa?";
/** Prefijo con el que el modelo sabe que el mensaje vino de una nota de voz transcrita. */
export const PREFIJO_NOTA_DE_VOZ = "🎤 Nota de voz (transcrita):";

export interface MensajeEntrante {
  tenant: Tenant;
  telefono: string;
  texto: string;
  /** Nota de voz: se transcribe dentro de la cola del cliente y su texto reemplaza a `texto`. */
  audio?: AudioEntrante;
  waMessageId?: string;
  nombrePerfil?: string;
  /** false en /test/chat: la respuesta se devuelve pero no se manda por WhatsApp. */
  enviarPorWhatsapp: boolean;
}

export interface ResultadoEntrada {
  respuesta: string | null;
  herramientas: string[];
  duplicado?: boolean;
  error?: boolean;
  /** La recepción atiende este chat desde el panel: se guardó el mensaje y Vivi no respondió. */
  controlHumano?: boolean;
}

// Cola por conversación: los mensajes de un mismo cliente se procesan de a uno
// para que el historial no se mezcle si escribe varias veces seguidas.
const colas = new Map<string, Promise<unknown>>();

export function enCola<T>(clave: string, tarea: () => Promise<T>): Promise<T> {
  const anterior = colas.get(clave) ?? Promise.resolve();
  const actual = anterior.catch(() => undefined).then(tarea);
  colas.set(clave, actual);
  void actual
    .catch(() => undefined)
    .finally(() => {
      if (colas.get(clave) === actual) colas.delete(clave);
    });
  return actual;
}

type ComandoDueno =
  | { tipo: "estado"; estado: string; id: number }
  | { tipo: "pagado"; id: number; monto?: number }
  | { tipo: "bono"; accion: "pagado" | "consultar" | "usado"; codigo: string };

/**
 * El dueño gestiona solicitudes respondiendo "CONFIRMAR 12", "RECHAZAR 12", "CANCELAR 12"
 * o "PAGADO 12" / "PAGADO 12 150000" (registra el abono y envía el voucher).
 */
function comandoDelDueno(texto: string): ComandoDueno | null {
  // Bonos regalo: "PAGADO RVB-XXXXXX", "BONO RVB-XXXXXX", "USADO RVB-XXXXXX"
  const bono = /^\s*(pagad[oa]|bono|usad[oa]|redimid[oa])\s+(rvb[\s-]*[2-9a-z]{6})\s*$/i.exec(texto);
  if (bono?.[1] && bono[2]) {
    const codigo = normalizarCodigo(bono[2]);
    const verbo = bono[1].toLowerCase();
    if (codigo) return { tipo: "bono", accion: verbo.startsWith("pagad") ? "pagado" : verbo === "bono" ? "consultar" : "usado", codigo };
  }
  const pago = /^\s*pagad[oa]\s+#?(\d+)(?:\s+\$?\s*([\d.,]+))?\s*$/i.exec(texto);
  if (pago?.[1]) {
    const monto = pago[2] ? Number(pago[2].replace(/[.,]/g, "")) : undefined;
    return { tipo: "pagado", id: Number(pago[1]), monto: monto && monto > 0 ? monto : undefined };
  }
  const m = /^\s*(confirmar|rechazar|cancelar)\s+#?(\d+)\s*$/i.exec(texto);
  if (!m || !m[1] || !m[2]) return null;
  const estados: Record<string, string> = { confirmar: "CONFIRMADA", rechazar: "RECHAZADA", cancelar: "CANCELADA" };
  const estado = estados[m[1].toLowerCase()];
  return estado ? { tipo: "estado", estado, id: Number(m[2]) } : null;
}

function describirError(error: unknown): Record<string, unknown> {
  if (error instanceof Anthropic.AuthenticationError) return { tipo: "anthropic_autenticacion", estado: error.status };
  if (error instanceof Anthropic.RateLimitError) return { tipo: "anthropic_limite_de_uso", estado: error.status };
  if (error instanceof Anthropic.APIConnectionError) return { tipo: "anthropic_conexion" };
  if (error instanceof Anthropic.APIError) return { tipo: "anthropic_api", estado: error.status, mensaje: error.message };
  return { tipo: "interno", err: error };
}

async function procesar(m: MensajeEntrante): Promise<ResultadoEntrada> {
  const { tenant } = m;
  const telefono = normalizarTelefono(m.telefono, tenant.config.codigo_pais);
  const log = logger.child({ tenant: tenant.id, cliente: ocultarTelefono(telefono) });

  const responder = async (texto: string): Promise<void> => {
    if (m.enviarPorWhatsapp) await enviarTexto(tenant, telefono, texto);
  };

  try {
    const conversacion = await obtenerOCrearConversacion(tenant, telefono, m.nombrePerfil);
    // Dueño y equipo: comandos y modo interno. Nadie más llega a esto.
    const miembro = tenant.miembroEquipo(telefono);
    // Handover: si la recepción tomó el chat, el mensaje se guarda para el panel y Vivi no responde.
    const atiendeRecepcion = !miembro && enControlHumano(conversacion);

    let textoEntrante = m.texto;
    if (m.audio) {
      const transcrito = await transcribirNotaDeVoz(tenant, m.audio);
      if (!transcrito) {
        if (atiendeRecepcion) {
          await guardarMensajeEntrante(conversacion.id, "🎤 [Nota de voz que no se pudo transcribir]", m.waMessageId);
          void notificarPanel(tenant, {
            titulo: conversacion.nombreCliente || `+${telefono}`,
            cuerpo: "🎤 Nota de voz",
            conversacionId: conversacion.id,
            importante: true,
          });
          return { respuesta: null, herramientas: [], controlHumano: true };
        }
        await responder(MENSAJE_AUDIO_NO_ENTENDIDO);
        return { respuesta: MENSAJE_AUDIO_NO_ENTENDIDO, herramientas: [], error: true };
      }
      textoEntrante = `${PREFIJO_NOTA_DE_VOZ} ${transcrito}`;
      log.info({ caracteres: transcrito.length }, "Nota de voz transcrita");
    }

    const nuevo = await guardarMensajeEntrante(conversacion.id, textoEntrante, m.waMessageId);
    if (!nuevo) return { respuesta: null, herramientas: [], duplicado: true };
    // Aviso al celular de la recepción (si aceptó notificaciones). No se espera.
    if (!miembro) {
      void notificarPanel(tenant, {
        titulo: conversacion.nombreCliente || `+${telefono}`,
        cuerpo: textoEntrante.replace(PREFIJO_NOTA_DE_VOZ, "🎤"),
        conversacionId: conversacion.id,
        importante: atiendeRecepcion || conversacion.estado === "ESCALADA",
      });
    }
    if (atiendeRecepcion) {
      log.info("Chat en manos de la recepción: Vivi no responde");
      return { respuesta: null, herramientas: [], controlHumano: true };
    }

    // Comandos del dueño: no pasan por el modelo.
    const comando = miembro ? comandoDelDueno(textoEntrante) : null;
    if (comando?.tipo === "bono") {
      if (comando.accion === "pagado") {
        const r = await registrarPagoBono(tenant, comando.codigo);
        await guardarRespuesta(conversacion.id, r.mensaje);
        if (r.pdf && r.archivo && m.enviarPorWhatsapp) await enviarDocumento(tenant, telefono, r.pdf, r.archivo, r.mensaje);
        else await responder(r.mensaje);
        return { respuesta: r.mensaje, herramientas: [] };
      }
      const mensaje =
        comando.accion === "consultar" ? await estadoBonoParaDueno(tenant, comando.codigo) : await marcarBonoUsado(tenant, comando.codigo);
      await guardarRespuesta(conversacion.id, mensaje);
      await responder(mensaje);
      return { respuesta: mensaje, herramientas: [] };
    }
    if (comando?.tipo === "pagado") {
      const resultado = await registrarPagoYEnviarVoucher(tenant, comando.id, comando.monto);
      await guardarRespuesta(conversacion.id, resultado.mensaje);
      if (resultado.pdf && resultado.archivo && m.enviarPorWhatsapp) {
        await enviarDocumento(tenant, telefono, resultado.pdf, resultado.archivo, resultado.mensaje);
      } else {
        await responder(resultado.mensaje);
      }
      return { respuesta: resultado.mensaje, herramientas: [] };
    }
    if (comando) {
      const resultado = await cambiarEstadoReserva(tenant, comando.id, comando.estado);
      await guardarRespuesta(conversacion.id, resultado.mensaje);
      await responder(resultado.mensaje);
      return { respuesta: resultado.mensaje, herramientas: [] };
    }

    const historial = await construirHistorial(conversacion.id);
    const { texto, herramientas } = await ejecutarAgente({
      tenant,
      conversacion,
      historial,
      log,
      ...(miembro ? { modo: "equipo" as const, miembro: miembro.nombre } : {}),
    });

    // Si la recepción tomó el chat mientras Vivi pensaba, la respuesta se descarta.
    if (!miembro && (await conversacionEnControlHumano(conversacion.id))) {
      log.info("La recepción tomó el chat durante la respuesta: se descarta la de Vivi");
      return { respuesta: null, herramientas, controlHumano: true };
    }

    await guardarRespuesta(conversacion.id, texto);
    await responder(texto);
    log.info({ herramientas }, "Mensaje atendido");

    // Mantenimiento de memoria: fuera del camino de la respuesta.
    void resumirSiHaceFalta(conversacion.id, resumirConversacion).catch((error: unknown) =>
      log.warn(describirError(error), "No se pudo resumir el historial"),
    );

    return { respuesta: texto, herramientas };
  } catch (error) {
    // Nada de esto tumba el servidor: se registra y el cliente recibe un mensaje amable.
    log.error(describirError(error), "No se pudo atender el mensaje");
    try {
      await responder(MENSAJE_FALLBACK);
    } catch (errorEnvio) {
      log.error({ err: errorEnvio }, "Tampoco se pudo enviar el mensaje de respaldo");
    }
    return { respuesta: MENSAJE_FALLBACK, herramientas: [], error: true };
  }
}

const DESCRIPCION_ADJUNTO: Record<string, string> = {
  image: "📷 [El cliente envió una foto]",
  video: "🎬 [El cliente envió un video]",
  document: "📄 [El cliente envió un documento]",
  sticker: "[El cliente envió un sticker]",
  location: "📍 [El cliente envió una ubicación]",
  contacts: "👤 [El cliente envió un contacto]",
  audio: "🎤 [El cliente envió una nota de voz]",
};

/**
 * Foto, documento, etc. Si la recepción atiende el chat, queda registrado en la
 * bandeja para que lo vea en el panel; si no, Vivi contesta que no puede verlo.
 * Devuelve true si se registró para la recepción.
 */
export function registrarAdjunto(tenant: Tenant, telefonoCrudo: string, tipo: string, waMessageId?: string): Promise<boolean> {
  const telefono = normalizarTelefono(telefonoCrudo, tenant.config.codigo_pais);
  return enCola(`${tenant.id}:${telefono}`, async () => {
    const conversacion = await prisma.conversacion.findUnique({ where: { tenantId_telefono: { tenantId: tenant.id, telefono } } });
    if (!conversacion || tenant.miembroEquipo(telefono) || !enControlHumano(conversacion)) return false;
    const texto = DESCRIPCION_ADJUNTO[tipo] ?? "[El cliente envió un adjunto]";
    if (await guardarMensajeEntrante(conversacion.id, texto, waMessageId)) {
      void notificarPanel(tenant, { titulo: conversacion.nombreCliente || `+${telefono}`, cuerpo: texto, conversacionId: conversacion.id, importante: true });
    }
    return true;
  });
}

export function procesarMensajeEntrante(m: MensajeEntrante): Promise<ResultadoEntrada> {
  const telefono = normalizarTelefono(m.telefono, m.tenant.config.codigo_pais);
  return enCola(`${m.tenant.id}:${telefono}`, () => procesar(m));
}
