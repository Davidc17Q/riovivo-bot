import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../config/env";
import { logger, ocultarTelefono } from "../config/logger";
import { prisma } from "../db/prisma";
import { enCola } from "../services/entrada";
import { enControlHumano, vencimientoControl } from "../services/handover";
import { listarTenants, type Tenant } from "../tenants/loader";
import { enviarTexto } from "../whatsapp/cliente";
import { borrarSuscripcion, clavePublicaPush, guardarSuscripcion, notificarPanel } from "./push";
import {
  abrirSesion,
  bloqueadoPorIntentos,
  cerrarSesion,
  panelHabilitado,
  registrarIntento,
  tenantDeSesion,
  tenantPorClave,
} from "./sesion";

// Bandeja de la recepción (handover): ver chats, tomar el control, responder y
// devolver el chat a Vivi. Página en /panel, API en /panel/api/*.

const PUBLICO = path.resolve(process.cwd(), "src", "panel", "publico");
const ESTATICOS: Record<string, string> = {
  "panel.css": "text/css; charset=utf-8",
  "panel.js": "text/javascript; charset=utf-8",
};
const VENTANA_MS = 24 * 60 * 60 * 1000;

declare module "fastify" {
  interface FastifyRequest {
    tenantPanel?: Tenant;
  }
}

function ventanaAbierta(ultimoEntranteEn: Date | null): boolean {
  return Boolean(ultimoEntranteEn && Date.now() - ultimoEntranteEn.getTime() < VENTANA_MS);
}

function vista(c: {
  controlHumanoHasta: Date | null;
  controlHumanoPor: string | null;
  ultimoEntranteEn: Date | null;
  estado: string;
}): Record<string, unknown> {
  const humano = enControlHumano(c);
  return {
    control: humano ? { hasta: c.controlHumanoHasta, por: c.controlHumanoPor } : null,
    ventanaAbierta: ventanaAbierta(c.ultimoEntranteEn),
    // Vivi escaló el caso al equipo y nadie lo ha atendido desde el panel.
    atencion: c.estado === "ESCALADA" && !humano,
  };
}

/** Explica en palabras simples por qué WhatsApp no aceptó el mensaje. */
function explicarFallo(error: string | undefined): string {
  const e = error ?? "";
  if (/131047|re-engagement|24 ?h/i.test(e)) {
    return "WhatsApp no deja escribirle a este cliente porque pasaron más de 24 horas desde su último mensaje. Podrás responderle cuando vuelva a escribir.";
  }
  if (/131005|access denied/i.test(e)) {
    return "WhatsApp rechazó el envío (acceso denegado). Suele ser un problema de la cuenta en Meta, por ejemplo el método de pago. El mensaje no llegó al cliente.";
  }
  if (/131030|allowed list/i.test(e)) {
    return "El número del bot es de prueba y este cliente no está en la lista de números permitidos en Meta. El mensaje no llegó.";
  }
  return `WhatsApp no aceptó el mensaje, así que no llegó al cliente. Detalle: ${e.slice(0, 200) || "error desconocido"}`;
}

const autorSchema = z.string().trim().max(40).optional();

export function registrarPanel(app: FastifyInstance): void {
  if (!panelHabilitado()) {
    logger.info("Panel de recepción desactivado: falta PANEL_PASSWORD (mínimo 6 caracteres)");
    return;
  }

  // ---------- Página ----------
  app.get("/panel", async (_req, reply) => {
    reply.header("Cache-Control", "no-store").type("text/html; charset=utf-8");
    return reply.send(fs.readFileSync(path.join(PUBLICO, "index.html")));
  });
  app.get<{ Params: { archivo: string } }>("/panel/:archivo", async (req, reply) => {
    const tipo = ESTATICOS[req.params.archivo];
    if (!tipo) return reply.code(404).send({ error: "No encontrado" });
    reply.header("Cache-Control", "no-cache").type(tipo);
    return reply.send(fs.readFileSync(path.join(PUBLICO, req.params.archivo)));
  });
  // Service worker de las notificaciones. Va en la raíz para poder cubrir /panel
  // (un script en /panel/ solo puede controlar /panel/...).
  app.get("/panel-sw.js", async (_req, reply) => {
    reply.header("Cache-Control", "no-cache").type("text/javascript; charset=utf-8");
    return reply.send(fs.readFileSync(path.join(PUBLICO, "sw.js")));
  });

  // Ícono y manifiesto públicos: permiten "Agregar a pantalla de inicio" en el celular.
  app.get("/panel/icono.png", async (_req, reply) => {
    const tenant = listarTenants()[0];
    const archivo = tenant ? path.join(env.tenantsDir, tenant.id, "icono.png") : "";
    if (!tenant || !fs.existsSync(archivo)) return reply.code(404).send();
    reply.header("Cache-Control", "max-age=86400").type("image/png");
    return reply.send(fs.readFileSync(archivo));
  });
  app.get("/panel/manifest.webmanifest", async (_req, reply) => {
    reply.type("application/manifest+json");
    return reply.send({
      name: "Bandeja de recepción",
      short_name: "Bandeja",
      start_url: "/panel",
      scope: "/panel",
      display: "standalone",
      background_color: "#243444",
      theme_color: "#243444",
      icons: [{ src: "/panel/icono.png", sizes: "512x512", type: "image/png", purpose: "any" }],
    });
  });
  app.get("/panel/logo.png", async (req, reply) => {
    const tenant = tenantDeSesion(req);
    const archivo = tenant ? path.join(env.tenantsDir, tenant.id, "logo.png") : "";
    if (!tenant || !fs.existsSync(archivo)) return reply.code(404).send();
    reply.header("Cache-Control", "max-age=86400").type("image/png");
    return reply.send(fs.readFileSync(archivo));
  });

  // ---------- Sesión ----------
  app.post("/panel/api/login", async (req, reply) => {
    const ip = req.ip;
    if (bloqueadoPorIntentos(ip)) return reply.code(429).send({ error: "Demasiados intentos. Espera 15 minutos." });
    const cuerpo = z.object({ clave: z.string().min(1).max(200) }).safeParse(req.body);
    const tenant = cuerpo.success ? tenantPorClave(cuerpo.data.clave) : undefined;
    registrarIntento(ip, Boolean(tenant));
    if (!tenant) return reply.code(401).send({ error: "Clave incorrecta" });
    abrirSesion(reply, tenant);
    return { ok: true, negocio: tenant.config.nombre };
  });
  app.post("/panel/api/logout", async (_req, reply) => {
    cerrarSesion(reply);
    return { ok: true };
  });

  const guard = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    reply.header("Cache-Control", "no-store");
    const tenant = tenantDeSesion(req);
    if (!tenant) {
      await reply.code(401).send({ error: "Sesión vencida" });
      return;
    }
    req.tenantPanel = tenant;
  };

  app.get("/panel/api/sesion", { preHandler: guard }, async (req) => {
    const t = req.tenantPanel as Tenant;
    return { negocio: t.config.nombre, pausaHoras: t.config.panel.pausa_horas };
  });

  // ---------- Notificaciones al celular ----------
  app.get("/panel/api/push/clave", { preHandler: guard }, async () => ({ clave: await clavePublicaPush() }));

  app.post("/panel/api/push/suscribir", { preHandler: guard }, async (req, reply) => {
    const cuerpo = z
      .object({
        suscripcion: z.object({
          endpoint: z.string().url().max(1000).startsWith("https://"),
          keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
        }),
        autor: autorSchema,
        modo: z.enum(["todos", "atencion"]).default("todos"),
      })
      .safeParse(req.body);
    if (!cuerpo.success) return reply.code(400).send({ error: "Suscripción inválida" });
    await guardarSuscripcion(req.tenantPanel as Tenant, cuerpo.data.suscripcion, cuerpo.data.autor || undefined, cuerpo.data.modo);
    return { ok: true };
  });

  app.post("/panel/api/push/probar", { preHandler: guard }, async (req, reply) => {
    const cuerpo = z.object({ endpoint: z.string().url().max(1000) }).safeParse(req.body);
    if (!cuerpo.success) return reply.code(400).send({ error: "Parámetros inválidos" });
    await notificarPanel(req.tenantPanel as Tenant, {
      titulo: "🔔 Aviso de prueba",
      cuerpo: "Así te llegarán los mensajes de los clientes.",
      conversacionId: 0,
      importante: true,
      endpoint: cuerpo.data.endpoint,
    });
    return { ok: true };
  });

  app.post("/panel/api/push/desuscribir", { preHandler: guard }, async (req, reply) => {
    const cuerpo = z.object({ endpoint: z.string().url().max(1000) }).safeParse(req.body);
    if (!cuerpo.success) return reply.code(400).send({ error: "Parámetros inválidos" });
    await borrarSuscripcion(req.tenantPanel as Tenant, cuerpo.data.endpoint);
    return { ok: true };
  });

  // ---------- Bandeja ----------
  app.get("/panel/api/conversaciones", { preHandler: guard }, async (req) => {
    const tenant = req.tenantPanel as Tenant;
    const conversaciones = await prisma.conversacion.findMany({
      where: { tenantId: tenant.id },
      orderBy: { actualizadoEn: "desc" },
      take: 300,
      include: { mensajes: { orderBy: { id: "desc" }, take: 1 } },
    });
    const items = conversaciones
      // El dueño y la recepción hablan con la Vivi interna: no son clientes.
      .filter((c) => !tenant.miembroEquipo(c.telefono) && c.mensajes.length > 0)
      .map((c) => {
        const ultimo = c.mensajes[0];
        return {
          id: c.id,
          nombre: c.nombreCliente,
          telefono: c.telefono,
          noLeidos: c.noLeidos,
          ultimo: ultimo ? { rol: ultimo.rol, texto: ultimo.contenido.slice(0, 140), en: ultimo.creadoEn } : null,
          ...vista(c),
        };
      })
      .sort((a, b) => (b.ultimo?.en.getTime() ?? 0) - (a.ultimo?.en.getTime() ?? 0));
    return { conversaciones: items };
  });

  const idSchema = z.object({ id: z.coerce.number().int().positive() });

  async function conversacionDelTenant(tenant: Tenant, id: number) {
    const c = await prisma.conversacion.findFirst({ where: { id, tenantId: tenant.id } });
    return c && !tenant.miembroEquipo(c.telefono) ? c : null;
  }

  app.get("/panel/api/conversaciones/:id/mensajes", { preHandler: guard }, async (req, reply) => {
    const tenant = req.tenantPanel as Tenant;
    const p = idSchema.safeParse(req.params);
    const q = z.object({ despues: z.coerce.number().int().nonnegative().optional() }).safeParse(req.query);
    if (!p.success || !q.success) return reply.code(400).send({ error: "Parámetros inválidos" });
    const c = await conversacionDelTenant(tenant, p.data.id);
    if (!c) return reply.code(404).send({ error: "Conversación no encontrada" });

    const despues = q.data.despues;
    const mensajes = despues
      ? await prisma.mensaje.findMany({ where: { conversacionId: c.id, id: { gt: despues } }, orderBy: { id: "asc" }, take: 200 })
      : (await prisma.mensaje.findMany({ where: { conversacionId: c.id }, orderBy: { id: "desc" }, take: 150 })).reverse();
    // Abrir el chat en el panel lo marca como leído.
    if (c.noLeidos > 0) await prisma.conversacion.update({ where: { id: c.id }, data: { noLeidos: 0 } });

    return {
      conversacion: { id: c.id, nombre: c.nombreCliente, telefono: c.telefono, ...vista(c) },
      mensajes: mensajes.map((m) => ({ id: m.id, rol: m.rol, autor: m.autor, texto: m.contenido, en: m.creadoEn })),
    };
  });

  app.post("/panel/api/conversaciones/:id/responder", { preHandler: guard }, async (req, reply) => {
    const tenant = req.tenantPanel as Tenant;
    const p = idSchema.safeParse(req.params);
    const cuerpo = z.object({ texto: z.string().trim().min(1).max(4000), autor: autorSchema }).safeParse(req.body);
    if (!p.success || !cuerpo.success) return reply.code(400).send({ error: "Escribe un mensaje (máximo 4000 caracteres)." });
    const inicial = await conversacionDelTenant(tenant, p.data.id);
    if (!inicial) return reply.code(404).send({ error: "Conversación no encontrada" });
    const autor = cuerpo.data.autor || "Recepción";

    // En la misma cola que los mensajes del cliente: nunca se cruza con una respuesta de Vivi.
    const resultado = await enCola(`${tenant.id}:${inicial.telefono}`, async () => {
      const c = await prisma.conversacion.findUniqueOrThrow({ where: { id: inicial.id } });
      const { token, phoneNumberId } = tenant.credenciales();
      if (token && phoneNumberId && !ventanaAbierta(c.ultimoEntranteEn)) {
        return { codigo: 409, cuerpo: { error: "fuera_de_ventana", mensaje: explicarFallo("24h") } };
      }
      const envio = await enviarTexto(tenant, c.telefono, cuerpo.data.texto);
      if (!envio.ok) {
        logger.warn({ tenant: tenant.id, cliente: ocultarTelefono(c.telefono), detalle: envio.error }, "El panel no pudo enviar el mensaje");
        return { codigo: 502, cuerpo: { error: "envio_fallido", mensaje: explicarFallo(envio.error) } };
      }
      // Responder = tomar el chat: Vivi se calla y el plazo se renueva con cada mensaje.
      const hasta = vencimientoControl(tenant);
      const [mensaje] = await prisma.$transaction([
        prisma.mensaje.create({ data: { conversacionId: c.id, rol: "agente", autor, contenido: cuerpo.data.texto } }),
        prisma.conversacion.update({
          where: { id: c.id },
          data: { controlHumanoHasta: hasta, controlHumanoPor: autor, estado: "ACTIVA", noLeidos: 0 },
        }),
      ]);
      return {
        codigo: 200,
        cuerpo: {
          ok: true,
          simulado: Boolean(envio.simulado),
          mensaje: { id: mensaje.id, rol: mensaje.rol, autor: mensaje.autor, texto: mensaje.contenido, en: mensaje.creadoEn },
          control: { hasta, por: autor },
        },
      };
    });
    return reply.code(resultado.codigo).send(resultado.cuerpo);
  });

  app.post("/panel/api/conversaciones/:id/pausar", { preHandler: guard }, async (req, reply) => {
    const tenant = req.tenantPanel as Tenant;
    const p = idSchema.safeParse(req.params);
    const cuerpo = z.object({ autor: autorSchema }).safeParse(req.body ?? {});
    if (!p.success || !cuerpo.success) return reply.code(400).send({ error: "Parámetros inválidos" });
    const c = await conversacionDelTenant(tenant, p.data.id);
    if (!c) return reply.code(404).send({ error: "Conversación no encontrada" });
    const autor = cuerpo.data.autor || "Recepción";
    const hasta = vencimientoControl(tenant);
    await prisma.conversacion.update({
      where: { id: c.id },
      data: { controlHumanoHasta: hasta, controlHumanoPor: autor, estado: "ACTIVA" },
    });
    return { ok: true, control: { hasta, por: autor } };
  });

  app.post("/panel/api/conversaciones/:id/reanudar", { preHandler: guard }, async (req, reply) => {
    const tenant = req.tenantPanel as Tenant;
    const p = idSchema.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: "Parámetros inválidos" });
    const c = await conversacionDelTenant(tenant, p.data.id);
    if (!c) return reply.code(404).send({ error: "Conversación no encontrada" });
    await prisma.conversacion.update({
      where: { id: c.id },
      data: { controlHumanoHasta: null, controlHumanoPor: null, estado: "ACTIVA" },
    });
    return { ok: true, control: null };
  });
}
