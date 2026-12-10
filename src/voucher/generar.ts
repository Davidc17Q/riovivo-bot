import fs from "node:fs";
import path from "node:path";
import type { Reserva } from "@prisma/client";
import PDFDocument from "pdfkit";
import { env } from "../config/env";
import { formatoPesos } from "../services/texto";
import type { Tenant } from "../tenants/loader";

// ---------- Sistema visual ----------

export const C = {
  noche: "#243444", // banda del encabezado (fondo del logo)
  tinta: "#1E2A36",
  suave: "#5D6C7A",
  tenue: "#8A97A3",
  linea: "#DDE4E9",
  agua: "#1C97A5", // acento de la marca
  aguaClara: "#8FD6DE",
  panel: "#F3F8F9",
};

const A4 = { ancho: 595.28, alto: 841.89 };
const M = 46; // margen lateral
const ANCHO = A4.ancho - M * 2;
const PIE = 56; // alto reservado para el pie

function fuente(paquete: string, archivo: string): string {
  return require.resolve(`@fontsource/${paquete}/files/${archivo}`);
}

export const F = {
  titulo: () => fuente("cormorant-garamond", "cormorant-garamond-latin-600-normal.woff"),
  cursiva: () => fuente("cormorant-garamond", "cormorant-garamond-latin-500-italic.woff"),
  texto: () => fuente("inter", "inter-latin-400-normal.woff"),
  medio: () => fuente("inter", "inter-latin-500-normal.woff"),
  fuerte: () => fuente("inter", "inter-latin-600-normal.woff"),
};

export function registrarFuentes(doc: PDFKit.PDFDocument): void {
  doc.registerFont("titulo", F.titulo());
  doc.registerFont("cursiva", F.cursiva());
  doc.registerFont("texto", F.texto());
  doc.registerFont("medio", F.medio());
  doc.registerFont("fuerte", F.fuerte());
}

// ---------- Datos del voucher ----------

export interface Asistente {
  nombre: string;
  documento?: string;
}

export function leerAsistentes(reserva: Pick<Reserva, "asistentes" | "nombre">): Asistente[] {
  try {
    const lista = JSON.parse(reserva.asistentes ?? "[]") as unknown;
    if (Array.isArray(lista)) {
      const validos = lista.filter(
        (a): a is Asistente => typeof a === "object" && a !== null && typeof (a as Asistente).nombre === "string",
      );
      if (validos.length > 0) return validos;
    }
  } catch {
    // JSON dañado: se usa el titular.
  }
  return [{ nombre: reserva.nombre }];
}

export function codigoVoucher(reserva: Pick<Reserva, "id">): string {
  return `RV-${String(reserva.id).padStart(4, "0")}`;
}

export function capitalizar(texto: string): string {
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}

function fechaLarga(d: Date, zona: string): string {
  return capitalizar(new Intl.DateTimeFormat("es-CO", { timeZone: zona, dateStyle: "full" }).format(d));
}

export function fechaCorta(d: Date, zona: string): string {
  return new Intl.DateTimeFormat("es-CO", { timeZone: zona, day: "numeric", month: "long", year: "numeric" }).format(d);
}

function fechaTarjeta(d: Date, zona: string): { fecha: string; dia: string } {
  const partes = new Intl.DateTimeFormat("es-CO", { timeZone: zona, weekday: "long", day: "numeric", month: "short", year: "numeric" }).formatToParts(d);
  const v = (t: string) => partes.find((p) => p.type === t)?.value ?? "";
  return { fecha: `${v("day")} ${v("month").replace(".", "")} ${v("year")}`, dia: capitalizar(v("weekday")) };
}

/** "CC 70.563.642": si solo vienen dígitos se asume cédula y se agrupan los miles. */
export function documentoLegible(doc: string): string {
  const limpio = doc.trim().replace(/\s+/g, " ");
  const m = /^(?:([A-Za-z]{1,4})\.?\s*)?([\d.\s]+)$/.exec(limpio);
  if (!m || !m[2]) return limpio;
  const digitos = m[2].replace(/\D/g, "");
  const tipo = (m[1] ?? "CC").toUpperCase();
  return `${tipo} ${digitos.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

function hora(d: Date, zona: string): string {
  return new Intl.DateTimeFormat("es-CO", { timeZone: zona, hour: "numeric", minute: "2-digit", hour12: true })
    .format(d)
    .replace(/\s+/g, " ");
}

export function itemDelCatalogo(tenant: Tenant, id: string): Record<string, unknown> | undefined {
  const c = tenant.catalogo;
  const todos = [...c.experiencias_por_persona, ...c.experiencias_dos_personas, ...c.hospedaje] as Record<string, unknown>[];
  return todos.find((i) => i.id === id);
}

function lista(valor: unknown): string[] {
  if (Array.isArray(valor)) return valor.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  if (typeof valor === "string" && valor.trim()) return [valor.trim()];
  return [];
}

export function incluyeDe(item: Record<string, unknown> | undefined): string[] {
  const texto = typeof item?.incluye === "string" ? item.incluye : "";
  return texto
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .map(capitalizar);
}

export function datosNegocio(tenant: Tenant): Record<string, unknown> {
  const c = tenant.catalogo as Record<string, unknown>;
  return ((c.negocio ?? c.spa ?? {}) as Record<string, unknown>) || {};
}

export function texto(valor: unknown): string | undefined {
  return typeof valor === "string" && valor.trim() ? valor.trim() : undefined;
}

export function telefonoLegible(t: string): string {
  const d = t.replace(/\D/g, "");
  return d.length === 10 ? `${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}` : t;
}

// ---------- Dibujo ----------

type Doc = PDFKit.PDFDocument;

export function etiqueta(doc: Doc, contenido: string, x: number, y: number, color = C.agua): void {
  doc.font("fuerte").fontSize(7).fillColor(color).text(contenido.toUpperCase(), x, y, { characterSpacing: 1.4, lineBreak: false });
}

function check(doc: Doc, x: number, y: number): void {
  doc.save().circle(x + 4.5, y + 4.5, 4.5).fill(C.agua);
  doc
    .moveTo(x + 2.4, y + 4.7)
    .lineTo(x + 3.9, y + 6.1)
    .lineTo(x + 6.7, y + 3.2)
    .lineWidth(1.1)
    .lineCap("round")
    .lineJoin("round")
    .stroke("#FFFFFF");
  doc.restore();
}

function punto(doc: Doc, x: number, y: number): void {
  doc.save().circle(x + 1.6, y + 1.6, 1.6).fill(C.aguaClara).restore();
}

/** Reparte elementos en dos columnas equilibrando la altura. */
function dosColumnas(alturas: number[]): [number[], number[]] {
  const total = alturas.reduce((a, b) => a + b, 0);
  const izq: number[] = [];
  const der: number[] = [];
  let acumulado = 0;
  alturas.forEach((h, i) => {
    if (acumulado + h / 2 <= total / 2) {
      izq.push(i);
      acumulado += h;
    } else der.push(i);
  });
  return [izq, der];
}

/**
 * Genera el voucher de una reserva en PDF (A4). Todo sale de la reserva y de los
 * archivos del tenant: catálogo (lo que incluye el plan, políticas) y logo.
 */
export async function generarVoucherPdf(tenant: Tenant, reserva: Reserva, emitido = new Date()): Promise<Buffer> {
  const zona = tenant.config.zona_horaria;
  const negocio = datosNegocio(tenant);
  const politicas = tenant.catalogo.politicas as Record<string, unknown>;
  const item = itemDelCatalogo(tenant, reserva.experienciaId);
  const esNoche = reserva.noches > 0;
  const asistentes = leerAsistentes(reserva);
  const total = reserva.totalEstimado ?? 0;
  const abonado = reserva.montoPagado ?? 0;
  const saldo = Math.max(total - abonado, 0);
  const ubicacion = texto(negocio.ubicacion)?.replace(/,\s*Colombia$/i, "");

  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 0, bottom: 0, left: M, right: M },
    info: {
      Title: `Voucher ${codigoVoucher(reserva)} · ${tenant.config.nombre}`,
      Author: tenant.config.nombre,
      Subject: `Reserva de ${reserva.experienciaNombre}`,
    },
  });
  registrarFuentes(doc);

  const partes: Buffer[] = [];
  doc.on("data", (b: Buffer) => partes.push(b));
  const fin = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(partes)));
    doc.on("error", reject);
  });

  const logo = path.join(env.tenantsDir, tenant.id, "logo.png");
  const hayLogo = fs.existsSync(logo);

  // ----- Encabezado -----
  const ALTO_ENC = 104;
  doc.rect(0, 0, A4.ancho, ALTO_ENC).fill(C.noche);
  doc.rect(0, ALTO_ENC, A4.ancho, 3).fill(C.agua);
  if (hayLogo) doc.image(logo, M - 6, 25, { height: 54 });
  else doc.font("titulo").fontSize(28).fillColor("#FFFFFF").text(tenant.config.nombre, M, 42, { lineBreak: false });

  const derecha = A4.ancho - M;
  doc.font("fuerte").fontSize(7).fillColor(C.aguaClara);
  const rotulo = "VOUCHER DE RESERVA";
  doc.text(rotulo, derecha - doc.widthOfString(rotulo, { characterSpacing: 1.4 }), 34, { characterSpacing: 1.4, lineBreak: false });
  doc.font("fuerte").fontSize(15).fillColor("#FFFFFF");
  const codigo = `N.º ${codigoVoucher(reserva)}`;
  doc.text(codigo, derecha - doc.widthOfString(codigo), 47, { lineBreak: false });
  doc.font("texto").fontSize(8).fillColor("#A9BAC7");
  const emision = `Emitido el ${fechaCorta(emitido, zona)}`;
  doc.text(emision, derecha - doc.widthOfString(emision), 68, { lineBreak: false });

  // ----- Título -----
  let y = ALTO_ENC + 26;
  etiqueta(doc, "Tu experiencia", M, y);
  y += 13;
  doc.font("titulo").fontSize(34).fillColor(C.tinta).text(reserva.experienciaNombre, M, y, { width: ANCHO, lineBreak: false });
  y += 38;
  const sub = [
    `Plan para ${reserva.personas} ${reserva.personas === 1 ? "persona" : "personas"}`,
    esNoche ? `${reserva.noches} ${reserva.noches === 1 ? "noche" : "noches"}` : "Pasadía",
    ubicacion,
  ]
    .filter(Boolean)
    .join("   ·   ");
  doc.font("texto").fontSize(9.5).fillColor(C.suave).text(sub, M, y, { width: ANCHO, lineBreak: false });
  y += 22;

  // ----- Fechas (tres tarjetas) -----
  const sesion = reserva.profInicio;
  const tarjetas: { rotulo: string; grande: string; detalle: string }[] = [];
  const conFecha = (rotulo: string, d: Date, detalle: string) => {
    const f = fechaTarjeta(d, zona);
    tarjetas.push({ rotulo, grande: f.fecha, detalle: `${f.dia} · ${detalle}` });
  };
  if (esNoche) {
    conFecha("Llegada", reserva.inicio, `desde las ${hora(reserva.inicio, zona)}`);
    conFecha("Salida", reserva.fin, `hasta las ${hora(reserva.fin, zona)}`);
    if (sesion) conFecha("Sesión de spa", sesion, hora(sesion, zona));
    else tarjetas.push({ rotulo: "Sesión de spa", grande: "Por coordinar", detalle: "El equipo te confirma la hora" });
  } else {
    conFecha("Fecha", reserva.inicio, "pasadía");
    tarjetas.push({ rotulo: "Llegada", grande: hora(sesion ?? reserva.inicio, zona), detalle: "Llega 15 min antes" });
    tarjetas.push({ rotulo: "Salida", grande: hora(reserva.fin, zona), detalle: "Fin de la jornada" });
  }
  const GAP = 10;
  const anchoTarjeta = (ANCHO - GAP * 2) / 3;
  const altoTarjeta = 64;
  tarjetas.forEach((t, i) => {
    const x = M + i * (anchoTarjeta + GAP);
    doc.roundedRect(x, y, anchoTarjeta, altoTarjeta, 7).lineWidth(0.8).stroke(C.linea);
    etiqueta(doc, t.rotulo, x + 12, y + 11, C.tenue);
    doc.font("titulo").fontSize(19).fillColor(C.tinta).text(t.grande, x + 12, y + 21, { width: anchoTarjeta - 24, lineBreak: false });
    doc.font("texto").fontSize(8.3).fillColor(C.suave).text(t.detalle, x + 12, y + 45, { width: anchoTarjeta - 24, lineBreak: false });
  });
  y += altoTarjeta + 16;

  // ----- Huéspedes y pago -----
  const anchoIzq = ANCHO * 0.5 - 8;
  const xPago = M + anchoIzq + 16;
  const anchoPago = ANCHO - anchoIzq - 16;

  const filaPago = 20;
  const altoPago = 28 + filaPago * 2 + 14 + 34;
  const altoHuespedes = 24 + asistentes.length * 30;
  const altoBloque = Math.max(altoPago, altoHuespedes);

  etiqueta(doc, asistentes.length > 1 ? "Huéspedes" : "Titular", M, y + 4, C.tenue);
  let yh = y + 22;
  for (const a of asistentes) {
    doc.font("medio").fontSize(10.5).fillColor(C.tinta).text(a.nombre, M, yh, { width: anchoIzq, lineBreak: false, ellipsis: true });
    if (a.documento) {
      doc.font("texto").fontSize(8.5).fillColor(C.suave).text(documentoLegible(a.documento), M, yh + 14, { lineBreak: false });
    }
    yh += 30;
  }

  doc.roundedRect(xPago, y, anchoPago, altoBloque, 8).fill(C.panel);
  const xi = xPago + 16;
  const anchoInterno = anchoPago - 32;
  etiqueta(doc, "Resumen de pago", xi, y + 14, C.tenue);
  const filas: [string, string][] = [
    ["Valor del plan", formatoPesos(total)],
    [reserva.pagadoEn ? `Abonado el ${fechaTarjeta(reserva.pagadoEn, zona).fecha}` : "Abonado", formatoPesos(abonado)],
  ];
  let yp = y + 32;
  for (const [nombre, valor] of filas) {
    doc.font("texto").fontSize(9).fillColor(C.suave).text(nombre, xi, yp, { lineBreak: false });
    doc.font("medio").fontSize(9.5).fillColor(C.tinta);
    doc.text(valor, xi + anchoInterno - doc.widthOfString(valor), yp, { lineBreak: false });
    yp += filaPago;
  }
  doc.moveTo(xi, yp + 2).lineTo(xi + anchoInterno, yp + 2).lineWidth(0.6).stroke(C.linea);
  yp += 12;
  doc.font("fuerte").fontSize(8.5).fillColor(C.tinta).text(saldo > 0 ? "Saldo a pagar en el spa" : "Plan pagado en su totalidad", xi, yp + 9, { lineBreak: false });
  doc.font("titulo").fontSize(22).fillColor(C.agua);
  const saldoTexto = formatoPesos(saldo);
  doc.text(saldoTexto, xi + anchoInterno - doc.widthOfString(saldoTexto), yp, { lineBreak: false });
  y += altoBloque + 20;

  // ----- Secciones de listas -----
  const asegurarEspacio = (alto: number): void => {
    if (y + alto <= A4.alto - PIE - 10) return;
    pie(doc, tenant, negocio);
    doc.addPage({ size: "A4", margins: { top: 0, bottom: 0, left: M, right: M } });
    doc.rect(0, 0, A4.ancho, 6).fill(C.noche);
    doc.font("fuerte").fontSize(7).fillColor(C.tenue).text(`VOUCHER ${codigoVoucher(reserva)}  ·  ${reserva.experienciaNombre.toUpperCase()}`, M, 26, {
      characterSpacing: 1.2,
      lineBreak: false,
    });
    y = 52;
  };

  const encabezadoSeccion = (titulo: string): void => {
    doc.font("titulo").fontSize(15).fillColor(C.tinta).text(titulo, M, y, { lineBreak: false });
    const anchoTitulo = doc.widthOfString(titulo);
    doc.moveTo(M + anchoTitulo + 10, y + 10).lineTo(M + ANCHO, y + 10).lineWidth(0.6).stroke(C.linea);
    y += 21;
  };

  const incluye = incluyeDe(item);
  if (incluye.length > 0) {
    const anchoCol = (ANCHO - 20) / 2;
    doc.font("texto").fontSize(9.5);
    const alturas = incluye.map((t) => doc.heightOfString(t, { width: anchoCol - 16 }) + 5);
    const [izq, der] = dosColumnas(alturas);
    const alto = Math.max(...[izq, der].map((col) => col.reduce((s, i) => s + (alturas[i] ?? 0), 0)));
    asegurarEspacio(alto + 30);
    encabezadoSeccion("Tu plan incluye");
    [izq, der].forEach((col, c) => {
      let yc = y;
      const x = M + c * (anchoCol + 20);
      for (const i of col) {
        check(doc, x, yc + 1.5);
        doc.font("texto").fontSize(9.5).fillColor(C.tinta).text(incluye[i] ?? "", x + 16, yc, { width: anchoCol - 16 });
        yc += alturas[i] ?? 0;
      }
    });
    y += alto + 4;
  }

  const noIncluye = lista(politicas.no_incluye);
  if (noIncluye.length > 0) {
    doc.font("texto").fontSize(8.5);
    const linea = `No incluye: ${noIncluye.join(" ")}`;
    const alto = doc.heightOfString(linea, { width: ANCHO });
    asegurarEspacio(alto + 12);
    doc.font("fuerte").fontSize(8.5).fillColor(C.suave).text("No incluye: ", M, y, { continued: true });
    doc.font("texto").fillColor(C.suave).text(noIncluye.join(" "), { width: ANCHO });
    y += alto + 14;
  }

  // Términos: dos columnas (antes de tu visita | cancelaciones)
  const importante = lista(politicas.importante);
  const cancelaciones = lista(politicas.cancelaciones);
  if (importante.length + cancelaciones.length > 0) {
    const anchoCol = (ANCHO - 24) / 2;
    const tam = 7.8;
    doc.font("texto").fontSize(tam);
    const altoCol = (items: string[]) => items.reduce((s, t) => s + doc.heightOfString(t, { width: anchoCol - 10, lineGap: 1 }) + 3.5, 0);
    const columnas = [
      { titulo: "Antes de tu visita", items: importante },
      { titulo: "Cancelaciones", items: cancelaciones },
    ].filter((c) => c.items.length > 0);
    const alto = Math.max(...columnas.map((c) => altoCol(c.items))) + 16;
    asegurarEspacio(alto + 30);
    encabezadoSeccion("Términos y condiciones");
    columnas.forEach((col, c) => {
      const x = M + c * (anchoCol + 24);
      let yc = y;
      etiqueta(doc, col.titulo, x, yc, C.agua);
      yc += 14;
      for (const t of col.items) {
        punto(doc, x, yc + 3.2);
        doc.font("texto").fontSize(tam).fillColor(C.suave).text(t, x + 10, yc, { width: anchoCol - 10, lineGap: 1 });
        yc += doc.heightOfString(t, { width: anchoCol - 10, lineGap: 1 }) + 3.5;
      }
    });
    y += alto;
  }

  pie(doc, tenant, negocio);
  doc.end();
  return fin;
}

function pie(doc: Doc, tenant: Tenant, negocio: Record<string, unknown>): void {
  const yPie = A4.alto - PIE + 6;
  doc.moveTo(M, yPie).lineTo(M + ANCHO, yPie).lineWidth(0.6).stroke(C.linea);

  const frase = texto(negocio.frase_marca);
  if (frase) {
    doc.font("cursiva").fontSize(11.5).fillColor(C.agua);
    doc.text(frase, M + (ANCHO - doc.widthOfString(frase)) / 2, yPie + 12, { lineBreak: false });
  }
  const telefono = texto(negocio.whatsapp);
  const contacto = [
    texto(negocio.web),
    texto(negocio.email),
    telefono ? `WhatsApp ${telefonoLegible(telefono)}` : undefined,
    texto(negocio.nit) ? `NIT ${texto(negocio.nit)}` : undefined,
  ]
    .filter(Boolean)
    .join("     ·     ");
  doc.font("texto").fontSize(7.5).fillColor(C.tenue);
  doc.text(contacto || tenant.config.nombre, M + (ANCHO - doc.widthOfString(contacto || tenant.config.nombre)) / 2, yPie + 32, { lineBreak: false });
}
