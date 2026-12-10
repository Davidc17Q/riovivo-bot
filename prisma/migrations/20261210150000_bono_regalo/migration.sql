-- Bono regalo
CREATE TABLE "Bono" (
    "id" SERIAL NOT NULL,
    "tenantId" TEXT NOT NULL,
    "codigo" TEXT NOT NULL,
    "conversacionId" INTEGER,
    "telefonoComprador" TEXT NOT NULL,
    "compradorNombre" TEXT NOT NULL,
    "experienciaId" TEXT NOT NULL,
    "experienciaNombre" TEXT NOT NULL,
    "personas" INTEGER NOT NULL,
    "beneficiarios" TEXT NOT NULL,
    "de" TEXT NOT NULL,
    "mensaje" TEXT NOT NULL,
    "precio" INTEGER NOT NULL,
    "estado" TEXT NOT NULL DEFAULT 'PENDIENTE_PAGO',
    "pagadoEn" TIMESTAMP(3),
    "venceEn" TIMESTAMP(3),
    "enviadoEn" TIMESTAMP(3),
    "usadoEn" TIMESTAMP(3),
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bono_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Bono_codigo_key" ON "Bono"("codigo");
CREATE INDEX "Bono_tenantId_estado_idx" ON "Bono"("tenantId", "estado");

ALTER TABLE "Bono" ADD CONSTRAINT "Bono_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
