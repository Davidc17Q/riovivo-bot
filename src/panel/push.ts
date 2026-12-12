import * as webpush from "web-push";
import { logger } from "../config/logger";
import { prisma } from "../db/prisma";
import type { Tenant } from "../tenants/loader";

// Notificaciones al celular de la recepción (Web Push). Las claves VAPID se generan
// una sola vez y se guardan en la base de datos: no hay que configurar nada en Railway.

const CLAVE_PUBLICA = "vapid_publica";
const CLAVE_PRIVADA = "vapid_privada";
let claves: { publica: string; privada: string } | null = null;

async function obtenerClaves(): Promise<{ publica: string; privada: string }> {
  if (claves) return claves;
  const guardadas = await prisma.ajuste.findMany({ where: { clave: { in: [CLAVE_PUBLICA, CLAVE_PRIVADA] } } });
  const publica = guardadas.find((a) => a.clave === CLAVE_PUBLICA)?.valor;
  const privada = guardadas.find((a) => a.clave === CLAVE_PRIVADA)?.valor;
  if (publica && privada) {
    claves = { publica, privada };
  } else {
    const nuevas = webpush.generateVAPIDKeys();
    // createMany + skipDuplicates: si dos peticiones las crean a la vez, gana la primera.
    await prisma.ajuste.createMany({
      data: [
        { clave: CLAVE_PUBLICA, valor: nuevas.publicKey },
        { clave: CLAVE_PRIVADA, valor: nuevas.privateKey },
      ],
      skipDuplicates: true,
    });
    claves = null;
    return obtenerClaves();
  }
  return claves;
}

export async function clavePublicaPush(): Promise<string> {
  return (await obtenerClaves()).publica;
}

export interface SuscripcionNavegador {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export async function guardarSuscripcion(tenant: Tenant, s: SuscripcionNavegador, autor: string | undefined, modo: string): Promise<void> {
  const datos = { tenantId: tenant.id, p256dh: s.keys.p256dh, auth: s.keys.auth, autor: autor ?? null, modo };
  await prisma.pushSuscripcion.upsert({ where: { endpoint: s.endpoint }, create: { endpoint: s.endpoint, ...datos }, update: datos });
}

export async function borrarSuscripcion(tenant: Tenant, endpoint: string): Promise<void> {
  await prisma.pushSuscripcion.deleteMany({ where: { tenantId: tenant.id, endpoint } });
}

/** Contacto del remitente que piden los servicios push (Apple, Google): la web del negocio. */
function sujetoVapid(tenant: Tenant): string {
  const web = (tenant.catalogo as { spa?: { web?: string } }).spa?.web?.trim();
  if (!web) return "mailto:panel@example.com";
  return web.startsWith("http") ? web : `https://${web}`;
}

export interface AvisoPush {
  titulo: string;
  cuerpo: string;
  conversacionId: number;
  /** true si el chat lo atiende la recepción o Vivi pidió ayuda: le llega también a quien eligió "solo importantes". */
  importante: boolean;
  /** Solo a este dispositivo (botón "Probar aviso"). */
  endpoint?: string;
}

/** Envía el aviso a todos los dispositivos suscritos. Nunca lanza: un fallo aquí no afecta al cliente. */
export async function notificarPanel(tenant: Tenant, aviso: AvisoPush): Promise<void> {
  try {
    const suscripciones = await prisma.pushSuscripcion.findMany({
      where: aviso.endpoint
        ? { tenantId: tenant.id, endpoint: aviso.endpoint }
        : { tenantId: tenant.id, ...(aviso.importante ? {} : { modo: "todos" }) },
    });
    if (suscripciones.length === 0) return;
    const { publica, privada } = await obtenerClaves();
    const carga = JSON.stringify({
      titulo: aviso.titulo,
      cuerpo: aviso.cuerpo.length > 160 ? `${aviso.cuerpo.slice(0, 157)}…` : aviso.cuerpo,
      url: `/panel?c=${aviso.conversacionId}`,
      etiqueta: `chat-${aviso.conversacionId}`,
    });
    let enviadas = 0;
    await Promise.all(
      suscripciones.map(async (s) => {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, carga, {
            vapidDetails: { subject: sujetoVapid(tenant), publicKey: publica, privateKey: privada },
            TTL: 60 * 60,
            urgency: "high",
          });
          await prisma.pushSuscripcion.update({ where: { id: s.id }, data: { ultimoEnvio: new Date() } });
          enviadas += 1;
        } catch (error) {
          const estado = (error as { statusCode?: number }).statusCode;
          // 404/410: el celular revocó el permiso o desinstaló la app.
          if (estado === 404 || estado === 410) await prisma.pushSuscripcion.delete({ where: { id: s.id } }).catch(() => undefined);
          else logger.warn({ tenant: tenant.id, estado }, "No se pudo enviar la notificación push");
        }
      }),
    );
    logger.info({ tenant: tenant.id, enviadas, dispositivos: suscripciones.length }, "Notificación push enviada");
  } catch (error) {
    logger.warn({ err: error, tenant: tenant.id }, "Fallo al preparar notificaciones push");
  }
}
