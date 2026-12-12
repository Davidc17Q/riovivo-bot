-- Handover: control humano por conversación y bandeja del panel
ALTER TABLE "Conversacion" ADD COLUMN "controlHumanoHasta" TIMESTAMP(3);
ALTER TABLE "Conversacion" ADD COLUMN "controlHumanoPor" TEXT;
ALTER TABLE "Conversacion" ADD COLUMN "noLeidos" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Mensaje" ADD COLUMN "autor" TEXT;
