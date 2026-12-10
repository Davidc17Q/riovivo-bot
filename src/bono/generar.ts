import fs from "node:fs";
import path from "node:path";
import type { Bono } from "@prisma/client";
import PDFDocument from "pdfkit";
import { env } from "../config/env";
import type { Tenant } from "../tenants/loader";
import {
  C,
  datosNegocio,
  etiqueta,
  fechaCorta,
  incluyeDe,
  itemDelCatalogo,
  registrarFuentes,
  telefonoLegible,
  texto,
} from "../voucher/generar";

// A4 horizontal
const W = 841.89;
const H = 595.28;
const PANEL = 292; // ancho del panel oscuro
const PAPEL = "#FBF8F3";
const X0 = PANEL + 46;
const ANCHO = W - X0 - 46;

export function leerBeneficiarios(bono: Pick<Bono, "beneficiarios">): string[] {
  try {
    const lista = JSON.parse(bono.beneficiarios) as unknown;
    if (Array.isArray(lista)) return lista.filter((n): n is string => typeof n === "string" && n.trim() !== "");
  } catch {
    // texto plano
  }
  return bono.beneficiarios.trim() ? [bono.beneficiarios.trim()] : [];
}

/** "Fabián & Paola" · "Ana, Luis & Marta" */
export function unirNombres(nombres: string[]): string {
  if (nombres.length <= 1) return nombres[0] ?? "";
  return `${nombres.slice(0, -1).join(", ")} & ${nombres[nombres.length - 1]}`;
}

function horaLegible(hhmm: string): string {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  const sufijo = h >= 12 ? "p. m." : "a. m.";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${sufijo}`;
}

/** Ajusta el tamaño de letra hasta que el texto quepa en el alto dado. */
function tamanoQueCabe(doc: PDFKit.PDFDocument, contenido: string, fuente: string, max: number, min: number, ancho: number, alto: number, lineGap = 0): number {
  for (let t = max; t > min; t -= 0.5) {
    doc.font(fuente).fontSize(t);
    if (doc.heightOfString(contenido, { width: ancho, lineGap }) <= alto) return t;
  }
  return min;
}

/** Ondas de agua (la gota del logo cayendo al río): círculos concéntricos tenues. */
function ondas(doc: PDFKit.PDFDocument, cx: number, cy: number): void {
  doc.save();
  doc.rect(0, 0, PANEL, H).clip();
  for (let i = 0; i < 16; i++) {
    const r = 34 + i * 24;
    doc.circle(cx, cy, r).lineWidth(0.7).strokeOpacity(Math.max(0.05, 0.26 - i * 0.014)).stroke(C.aguaClara);
  }
  doc.restore();
}

/**
 * Bono regalo en PDF (A4 horizontal). Sin precio: es un regalo.
 * Plan y lo que incluye salen del catálogo; nombres, firma y dedicatoria, de quien regala.
 */
export async function generarBonoPdf(tenant: Tenant, bono: Bono): Promise<Buffer> {
  const zona = tenant.config.zona_horaria;
  const negocio = datosNegocio(tenant);
  const item = itemDelCatalogo(tenant, bono.experienciaId);
  const beneficiarios = leerBeneficiarios(bono);

  const doc = new PDFDocument({
    size: [W, H],
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
    info: { Title: `Bono regalo ${bono.codigo} · ${tenant.config.nombre}`, Author: tenant.config.nombre },
  });
  registrarFuentes(doc);
  const partes: Buffer[] = [];
  doc.on("data", (b: Buffer) => partes.push(b));
  const fin = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(partes)));
    doc.on("error", reject);
  });

  // ----- Panel izquierdo -----
  doc.rect(0, 0, PANEL, H).fill(C.noche);
  ondas(doc, PANEL * 0.42, H + 40);
  doc.rect(PANEL, 0, 3, H).fill(C.agua);

  const logo = path.join(env.tenantsDir, tenant.id, "logo.png");
  if (fs.existsSync(logo)) doc.image(logo, 34, 36, { height: 50 });
  else doc.font("titulo").fontSize(24).fillColor("#FFFFFF").text(tenant.config.nombre, 40, 48, { lineBreak: false });

  etiqueta(doc, "Un regalo para ti", 40, 176, C.aguaClara);
  doc.font("titulo").fontSize(62).fillColor("#FFFFFF").text("Bono", 38, 192, { lineBreak: false });
  doc.font("cursiva").fontSize(62).fillColor(C.aguaClara).text("regalo", 38, 252, { lineBreak: false });
  const ubicacion = texto(negocio.ubicacion)?.replace(/,\s*Colombia$/i, "");
  doc
    .font("texto")
    .fontSize(9.5)
    .fillColor("#B4C3CF")
    .text(`Un día para descansar, reconectar y dejarse consentir en ${tenant.config.nombre}${ubicacion ? `, ${ubicacion}` : ""}.`, 40, 338, {
      width: PANEL - 80,
      lineGap: 2.5,
    });

  // Código y vigencia
  const yCod = H - 128;
  doc.roundedRect(40, yCod, PANEL - 80, 82, 8).lineWidth(0.8).strokeOpacity(0.35).stroke(C.aguaClara);
  doc.strokeOpacity(1);
  etiqueta(doc, "Código del bono", 56, yCod + 15, C.aguaClara);
  doc.font("fuerte").fontSize(17).fillColor("#FFFFFF").text(bono.codigo, 56, yCod + 29, { characterSpacing: 1.6, lineBreak: false });
  doc
    .font("texto")
    .fontSize(8.5)
    .fillColor("#B4C3CF")
    .text(bono.venceEn ? `Válido hasta el ${fechaCorta(bono.venceEn, zona)}` : "Vigencia desde la fecha de pago", 56, yCod + 55, { lineBreak: false });

  // ----- Panel derecho (papel) -----
  doc.rect(PANEL + 3, 0, W - PANEL - 3, H).fill(PAPEL);

  let y = 54;
  etiqueta(doc, beneficiarios.length > 1 ? "Para" : "Para ti", X0, y);
  y += 12;
  const nombres = unirNombres(beneficiarios);
  let tNombre = 46;
  doc.font("cursiva");
  while (tNombre > 26 && doc.fontSize(tNombre).widthOfString(nombres) > ANCHO) tNombre -= 1;
  doc.fontSize(tNombre).fillColor(C.tinta).text(nombres, X0, y, { width: ANCHO, lineBreak: false });
  y += tNombre + 18;

  // Dedicatoria (texto de quien regala, tal cual)
  const mensaje = bono.mensaje.trim();
  const ALTO_MENSAJE = 150;
  if (mensaje) {
    const t = tamanoQueCabe(doc, mensaje, "cursiva", 17, 11, ANCHO, ALTO_MENSAJE, 2);
    doc.font("cursiva").fontSize(t).fillColor("#3B4856").text(mensaje, X0, y, { width: ANCHO, lineGap: 2 });
    y += Math.min(doc.heightOfString(mensaje, { width: ANCHO, lineGap: 2 }), ALTO_MENSAJE) + 14;
  }
  if (bono.de.trim()) {
    doc.font("cursiva").fontSize(16).fillColor(C.agua).text(`— ${bono.de.trim()}`, X0, y, { width: ANCHO, lineBreak: false });
    y += 30;
  }

  // ----- Experiencia -----
  y = Math.max(y + 6, 318);
  doc.moveTo(X0, y).lineTo(X0 + ANCHO, y).lineWidth(0.6).stroke(C.linea);
  y += 18;
  etiqueta(doc, "Tu experiencia", X0, y);
  y += 12;
  doc.font("titulo").fontSize(28).fillColor(C.tinta).text(bono.experienciaNombre, X0, y, { lineBreak: false });
  const anchoPlan = doc.widthOfString(bono.experienciaNombre);

  const tipo = typeof item?.tipo === "string" ? item.tipo : "";
  const horario = typeof item?.horario === "string" ? item.horario : "";
  const [desde, hasta] = horario.split("-");
  const detalle = [
    tipo === "noche" ? "Una noche de descanso" : desde && hasta ? `Pasadía de ${horaLegible(desde)} a ${horaLegible(hasta)}` : "Pasadía",
    `para ${bono.personas} ${bono.personas === 1 ? "persona" : "personas"}`,
  ].join(" · ");
  doc.font("texto").fontSize(9.5).fillColor(C.suave).text(detalle, X0 + anchoPlan + 14, y + 13, { lineBreak: false });
  y += 40;

  const incluye = incluyeDe(item);
  if (incluye.length > 0) {
    const linea = incluye.join("   ·   ");
    const t = tamanoQueCabe(doc, linea, "texto", 9.5, 7.5, ANCHO, 58, 3);
    doc.font("fuerte").fontSize(t).fillColor(C.tinta).text("Incluye   ", X0, y, { continued: true, lineGap: 3 });
    doc.font("texto").fillColor(C.suave).text(linea, { width: ANCHO, lineGap: 3 });
  }

  // ----- Pie -----
  const yPie = H - 62;
  doc.moveTo(X0, yPie).lineTo(X0 + ANCHO, yPie).lineWidth(0.6).stroke(C.linea);
  const telefono = texto(negocio.whatsapp);
  doc
    .font("medio")
    .fontSize(9)
    .fillColor(C.tinta)
    .text(telefono ? `Reserva tu fecha por WhatsApp ${telefonoLegible(telefono)}` : "Reserva tu fecha con nuestro equipo", X0, yPie + 13, { lineBreak: false });
  const web = texto(negocio.web);
  if (web) {
    doc.font("texto").fontSize(9).fillColor(C.agua);
    doc.text(web, X0 + ANCHO - doc.widthOfString(web), yPie + 13, { lineBreak: false });
  }
  doc
    .font("texto")
    .fontSize(7.5)
    .fillColor(C.tenue)
    .text(
      `Presenta este bono o su código al reservar. Válido para una sola visita${bono.venceEn ? ` hasta el ${fechaCorta(bono.venceEn, zona)}` : ""}, según disponibilidad. Aplican los términos y condiciones de ${tenant.config.nombre}.`,
      X0,
      yPie + 30,
      { width: ANCHO },
    );

  doc.end();
  return fin;
}
