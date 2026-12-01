import { AtendeNativeLicenseService } from "@/application/billing/atende-native-license-service";
import { pool } from "@/infrastructure/db/client";
import { AtendeLicenseTransport } from "@/infrastructure/integration/atendevendeia-license-transport";
import { AsaasAtendePaymentReadOnlyClient } from "./asaas-atende-payment-readonly-client";
import { PostgresAtendeLicenseRepository } from "./postgres-atende-license-repository";

export const atendeNativeLicenseService = new AtendeNativeLicenseService(
  new PostgresAtendeLicenseRepository(pool), new AsaasAtendePaymentReadOnlyClient(), new AtendeLicenseTransport(),
);
