import { AtendeLicenseDispatcher } from "@/application/billing/atende-license-dispatcher";
import { AtendeLicenseSourceService, type AtendeLicenseConfigurationPort } from "@/application/billing/atende-license-source-service";
import { nativeAtendeCatalog } from "@/domain/billing/atende-license-catalog";
import { pool } from "@/infrastructure/db/client";
import { AtendeLicenseTransport, FileLicenseBindingResolver } from "@/infrastructure/integration/atende-license-transport";
import { AsaasAtendePaymentReadOnlyClient } from "./asaas-atende-payment-readonly-client";
import { PostgresAtendeLicenseSourceRepository } from "./postgres-atende-license-source-repository";

/** Server-only composition. Browser input never supplies an origin, key file,
 * provider result or catalog snapshot. Independent kill switches default OFF. */
export function composeAtendeLicenseOperations() {
  const repository = new PostgresAtendeLicenseSourceRepository(pool);
  const resolver = new FileLicenseBindingResolver();
  const configuration: AtendeLicenseConfigurationPort = {
    async resolveWriteTarget(scope) {
      const target = resolver.resolve(scope).binding;
      return { origin: target.origin, keyId: target.keyId, secretRef: target.secretRef, configurationVersion: target.configurationVersion };
    },
    async verifyPublishedCatalog(input) {
      if (input.tenantId !== process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID) return null;
      return nativeAtendeCatalog(input.planCode, input.catalogVersion, input.catalogSha256);
    },
  };
  return {
    source: new AtendeLicenseSourceService(repository, { configuration, readback: new AsaasAtendePaymentReadOnlyClient() }),
    dispatcher: new AtendeLicenseDispatcher(repository, new AtendeLicenseTransport({ bindings: resolver })),
  };
}
