import { z } from "zod";
import { crearBono } from "../bono/servicio";
import { definirHerramienta } from "./definicion";

export const crearBonoRegalo = definirHerramienta({
  nombre: "crear_bono_regalo",
  descripcion:
    "Registra un bono regalo (un plan para regalarle a otra persona, sin fecha) y devuelve su código, el valor y los datos de pago. El bono se paga completo; cuando el equipo verifica el pago, al comprador le llega el bono en PDF. Úsala solo cuando el cliente confirmó el plan y ya tienes: nombres de quienes reciben el regalo, de parte de quién (firma), la dedicatoria y el nombre de quien compra.",
  esquema: z.object({
    experiencia: z.string().describe("Id del plan según el catálogo (p. ej. 'vitalia', 'namaste', 'romantico')."),
    personas: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe("Solo para experiencias por persona: cuántas personas incluye el regalo. Los planes de pareja ya son para 2."),
    beneficiarios: z
      .array(z.string().min(1).max(60))
      .min(1)
      .max(10)
      .describe("Cómo quiere el cliente que aparezcan los nombres en el bono, p. ej. ['Fabián', 'Paola'] o ['Mamá']."),
    de: z.string().min(2).max(80).describe("La firma, tal como la quiere el cliente: 'Familia Villa Palacios', 'Tus hijos'."),
    mensaje: z
      .string()
      .min(1)
      .max(420)
      .describe("La dedicatoria EXACTA que eligió el cliente, sin cambiarle palabras. Solo si el cliente pidió que se la escribieras y aprobó tu propuesta, va tu texto."),
    comprador_nombre: z.string().min(2).max(120).describe("Nombre de quien compra el bono."),
  }),
  async ejecutar(ctx, e) {
    return crearBono(ctx.tenant, {
      experiencia: e.experiencia,
      personas: e.personas,
      beneficiarios: e.beneficiarios.map((n) => n.trim()),
      de: e.de.trim(),
      mensaje: e.mensaje.trim(),
      compradorNombre: e.comprador_nombre.trim(),
      telefono: ctx.telefono,
      conversacionId: ctx.conversacionId,
    });
  },
});
