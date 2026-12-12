import crypto from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { env, leerEnv } from "../config/env";
import { listarTenants, obtenerTenant, type Tenant } from "../tenants/loader";

// Sesión del panel: cookie firmada (HMAC) sin dependencias ni tabla de sesiones.
// La firma usa la clave del panel, así que cambiar PANEL_PASSWORD cierra todas las sesiones.

const COOKIE = "rv_panel";
const DURACION_MS = 30 * 24 * 60 * 60 * 1000;

function clavePanel(tenant: Tenant): string | undefined {
  const clave = leerEnv(tenant.config.panel.clave_env);
  return clave && clave.length >= 6 ? clave : undefined;
}

function firmar(tenant: Tenant, carga: string): string {
  return crypto.createHmac("sha256", `panel:${tenant.id}:${clavePanel(tenant) ?? ""}`).update(carga).digest("base64url");
}

function iguales(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** ¿Algún negocio tiene panel? Sin clave configurada el panel no se publica. */
export function panelHabilitado(): boolean {
  return listarTenants().some((t) => clavePanel(t));
}

/** Busca el negocio cuya clave coincide (comparación en tiempo constante). */
export function tenantPorClave(clave: string): Tenant | undefined {
  let encontrado: Tenant | undefined;
  for (const t of listarTenants()) {
    const esperada = clavePanel(t);
    const h1 = crypto.createHash("sha256").update(clave).digest("hex");
    const h2 = crypto.createHash("sha256").update(esperada ?? crypto.randomUUID()).digest("hex");
    if (esperada && iguales(h1, h2)) encontrado = t;
  }
  return encontrado;
}

export function abrirSesion(reply: FastifyReply, tenant: Tenant): void {
  const carga = Buffer.from(JSON.stringify({ t: tenant.id, exp: Date.now() + DURACION_MS })).toString("base64url");
  const valor = `${carga}.${firmar(tenant, carga)}`;
  const seguro = env.esProduccion ? "; Secure" : "";
  reply.header("Set-Cookie", `${COOKIE}=${valor}; Path=/panel; HttpOnly; SameSite=Strict; Max-Age=${DURACION_MS / 1000}${seguro}`);
}

export function cerrarSesion(reply: FastifyReply): void {
  reply.header("Set-Cookie", `${COOKIE}=; Path=/panel; HttpOnly; SameSite=Strict; Max-Age=0`);
}

function leerCookie(req: FastifyRequest): string | undefined {
  const cabecera = req.headers.cookie;
  if (!cabecera) return undefined;
  for (const parte of cabecera.split(";")) {
    const [nombre, ...resto] = parte.trim().split("=");
    if (nombre === COOKIE) return resto.join("=");
  }
  return undefined;
}

/** Negocio de la sesión, o undefined si no hay sesión válida. */
export function tenantDeSesion(req: FastifyRequest): Tenant | undefined {
  const valor = leerCookie(req);
  if (!valor) return undefined;
  const [carga, firma] = valor.split(".");
  if (!carga || !firma) return undefined;
  try {
    const datos = JSON.parse(Buffer.from(carga, "base64url").toString("utf8")) as { t?: unknown; exp?: unknown };
    if (typeof datos.t !== "string" || typeof datos.exp !== "number" || datos.exp < Date.now()) return undefined;
    const tenant = obtenerTenant(datos.t);
    if (!tenant || !clavePanel(tenant) || !iguales(firma, firmar(tenant, carga))) return undefined;
    return tenant;
  } catch {
    return undefined;
  }
}

// Freno a los intentos de adivinar la clave: 8 fallos por IP cada 15 minutos.
const intentos = new Map<string, { fallos: number; desde: number }>();
const VENTANA_INTENTOS = 15 * 60 * 1000;

export function bloqueadoPorIntentos(ip: string): boolean {
  const r = intentos.get(ip);
  if (!r || Date.now() - r.desde > VENTANA_INTENTOS) return false;
  return r.fallos >= 8;
}

export function registrarIntento(ip: string, ok: boolean): void {
  if (ok) {
    intentos.delete(ip);
    return;
  }
  const r = intentos.get(ip);
  if (!r || Date.now() - r.desde > VENTANA_INTENTOS) intentos.set(ip, { fallos: 1, desde: Date.now() });
  else r.fallos += 1;
}
