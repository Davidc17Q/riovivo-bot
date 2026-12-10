import { z } from "zod";
import { prisma } from "../db/prisma";
import { describirBono, normalizarCodigo } from "../bono/servicio";
import { definirHerramienta } from "./definicion";

export const consultarBono = definirHerramienta({
  nombre: "consultar_bono",
  descripcion:
    "Revisa en el registro un bono regalo por su código (formato RVB-XXXXXX): si es válido, ya se usó, está vencido o sin pagar, y qué plan incluye. Úsala cuando alguien quiere usar un bono que le regalaron.",
  esquema: z.object({ codigo: z.string().min(6).max(30).describe("Código del bono tal como lo dio el cliente.") }),
  async ejecutar(ctx, { codigo }) {
    const normalizado = normalizarCodigo(codigo);
    if (!normalizado) return { encontrado: false, detalle: "Ese no parece un código de bono (formato RVB-XXXXXX). Pídele que lo revise." };
    const bono = await prisma.bono.findFirst({ where: { tenantId: ctx.tenant.id, codigo: normalizado } });
    if (!bono) return { encontrado: false, codigo: normalizado, detalle: "No hay ningún bono con ese código. Pídele que lo revise; si insiste, pásale el caso al equipo." };
    return {
      encontrado: true,
      ...describirBono(ctx.tenant, bono),
      indicacion:
        "Si es válido: pregúntale qué fecha (y para pasadías, qué hora) quiere, revisa con consultar_disponibilidad y luego avisa al equipo con notificar_humano (motivo 'uso_de_bono', con código, plan, nombres y fecha) para que confirme. El bono ya está pagado: no pidas depósito ni crees una solicitud de reserva. Si no es válido, explícale amablemente por qué y ofrécele hablar con el equipo.",
    };
  },
});
