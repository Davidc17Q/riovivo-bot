-- Voucher de reserva: asistentes (nombre y documento), pago registrado por el equipo y envío del voucher.
ALTER TABLE "Reserva" ADD COLUMN "asistentes" TEXT;
ALTER TABLE "Reserva" ADD COLUMN "montoPagado" INTEGER;
ALTER TABLE "Reserva" ADD COLUMN "pagadoEn" TIMESTAMP(3);
ALTER TABLE "Reserva" ADD COLUMN "voucherEnviadoEn" TIMESTAMP(3);
