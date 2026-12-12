-- Notificaciones push del panel de recepción
CREATE TABLE "PushSuscripcion" (
    "id" SERIAL NOT NULL,
    "tenantId" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "autor" TEXT,
    "modo" TEXT NOT NULL DEFAULT 'todos',
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ultimoEnvio" TIMESTAMP(3),
    CONSTRAINT "PushSuscripcion_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PushSuscripcion_endpoint_key" ON "PushSuscripcion"("endpoint");
CREATE INDEX "PushSuscripcion_tenantId_idx" ON "PushSuscripcion"("tenantId");

CREATE TABLE "Ajuste" (
    "clave" TEXT NOT NULL,
    "valor" TEXT NOT NULL,
    CONSTRAINT "Ajuste_pkey" PRIMARY KEY ("clave")
);
