import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AtendeLicenseSourceService, type AtendeLicenseSourceRepository, type AtendePaymentReadbackPort } from "@/application/billing/atende-license-source-service";
import { AsaasAtendePaymentReadOnlyClient } from "@/infrastructure/billing/asaas-atende-payment-readonly-client";
import { ATENDE_LICENSE_CATALOG_SHA256, ATENDE_LICENSE_CATALOG_VERSION } from "@/domain/billing/atende-license-catalog";
import { atendeFixtureConfiguration } from "./fixtures/atende-license-source.fixture";

const at = new Date("2026-12-01T12:00:00.000Z"), tenantId = "synthetic-command-organization";
const context = { tenantId, userId: "synthetic-operator", role: "owner" as const, correlationId: "synthetic-correlation" };
const proof = { userId: context.userId, verifiedAt: at };
const productId = randomUUID(), contractId = randomUUID(), invoiceId = randomUUID(), gatewayAccountId = randomUUID();
const selector = { productId, contractId };
const paymentScope = { tenantId, gatewayAccountId, provider: "asaas" as const, environment: "production" as const, secretRef: "env:FMCC_ASAAS_SYNTHETIC_C04_SECRET" };
const expectation = { paymentId: "pay_synthetic", providerCustomerRef: "cus_synthetic", invoiceId, amountMinor: 1000, currency: "BRL" as const };

function setup(options: { readback?: AtendePaymentReadbackPort; enabled?: boolean; clock?: () => Date } = {}) {
  vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", tenantId);
  const evidenceId = randomUUID();
  const repository = {
    registerWriteBinding: vi.fn(), revokeWriteBinding: vi.fn(), registerPlanMapping: vi.fn(), registerContract: vi.fn(),
    prepareFirstGrant: vi.fn(), retrySameCommand: vi.fn(), finishObservation: vi.fn(),
    beginObservation: vi.fn(async () => ({ result: { evidenceId, state: "observing" as const, outcome: "needs_attention" as const,
      observedAt: null, expiresAt: null, replayed: false }, request: { scope: paymentScope, expected: expectation } })),
  } satisfies AtendeLicenseSourceRepository;
  const configuration = atendeFixtureConfiguration(), readback = options.readback ?? { read: vi.fn(async () => "settled_verified" as const) };
  const service = new AtendeLicenseSourceService(repository, { configuration, readback, clock: options.clock ?? (() => at),
    readbackEnabled: options.enabled === undefined ? undefined : () => options.enabled! });
  return { service, repository, configuration, readback, evidenceId };
}
afterEach(() => vi.unstubAllEnvs());

describe("native C04 source authorization and server-owned configuration", () => {
  it("checks corporate ownership and a real recent same-actor step-up inside the service", async () => {
    const { service, repository } = setup();
    for (const actor of [{ ...context, tenantId: "another-organization" }, { ...context, role: "viewer" as const }, { ...context, userId: "" }]) {
      await expect(service.prepareFirstGrant(actor, proof, selector)).rejects.toThrow();
    }
    for (const invalid of [{ ...proof, userId: "another-actor" }, { ...proof, verifiedAt: new Date(at.getTime() - 300_001) },
      { ...proof, verifiedAt: new Date(at.getTime() + 1) }, { ...proof, verifiedAt: new Date(NaN) }]) {
      await expect(service.prepareFirstGrant(context, invalid, selector)).rejects.toThrow("atende_license_source_denied");
    }
    expect(repository.prepareFirstGrant).not.toHaveBeenCalled();
  });

  it("does not let HTTP selectors override tenant, dates, settlement or target authority", async () => {
    const { service, repository } = setup();
    const untrustedSelector = { ...selector, tenantId: "other" };
    await expect(service.prepareFirstGrant(context, proof, untrustedSelector)).rejects.toThrow("atende_license_source_denied");
    await expect(service.registerContract(context, proof, { productId, invoiceId, writeBindingId: randomUUID(), mappingId: randomUUID(),
      periodStart: "2026-12-01", periodEnd: at.toISOString(), sourceRef: "synthetic:contract" })).rejects.toThrow("atende_license_source_denied");
    const input = { productId, sourceId: randomUUID(), subscriptionId: randomUUID(), generation: 1, sourceRef: "synthetic:write-binding" };
    const untrustedBinding = { ...input, origin: "https://caller.invalid" };
    await expect(service.registerWriteBinding(context, proof, untrustedBinding)).rejects.toThrow("atende_license_source_denied");
    expect(repository.prepareFirstGrant).not.toHaveBeenCalled(); expect(repository.registerContract).not.toHaveBeenCalled(); expect(repository.registerWriteBinding).not.toHaveBeenCalled();
  });

  it("denies absent native configuration and a C08 read credential even with owner step-up", async () => {
    const { service, repository, configuration } = setup();
    const input = { productId, sourceId: randomUUID(), subscriptionId: randomUUID(), generation: 1, sourceRef: "synthetic:write-binding" };
    configuration.resolveWriteTarget = async () => null;
    await expect(service.registerWriteBinding(context, proof, input)).rejects.toThrow("atende_license_source_denied");
    configuration.resolveWriteTarget = async () => ({ origin: "https://synthetic-atende.invalid", keyId: "synthetic", configurationVersion: "v1", secretRef: "env:FMCC_ATENDEVENDEIA_COMMERCIAL_READ_TOKEN" });
    await expect(service.registerWriteBinding(context, proof, input)).rejects.toThrow("atende_license_source_denied");
    expect(repository.registerWriteBinding).not.toHaveBeenCalled();
  });

  it("snapshots only the catalog bytes verified by the server port and rechecks step-up after I/O", async () => {
    const { service, repository, configuration } = setup();
    const input = { productId, sourceId: randomUUID(), commercialPlanCode: "NATIVE_BASIC_MONTHLY", mappingRevision: 1,
      offerRevision: 1, planCode: "BASIC" as const, catalogVersion: ATENDE_LICENSE_CATALOG_VERSION, catalogSha256: ATENDE_LICENSE_CATALOG_SHA256, sourceRef: "synthetic:offer" };
    await service.registerPlanMapping(context, proof, input);
    expect(repository.registerPlanMapping).toHaveBeenCalledOnce();
    const raw = repository.registerPlanMapping.mock.calls[0][2]; expect(raw).toContain('"PREMIUM"'); expect(raw).toContain('"features"');
    configuration.verifyPublishedCatalog = async () => ({ canonicalCatalog: '{"plan":"fake"}' });
    await expect(service.registerPlanMapping(context, proof, input)).rejects.toThrow("atende_license_source_denied");
    let clock = at; const slow = setup({ clock: () => clock });
    slow.configuration.resolveWriteTarget = async () => { clock = new Date(at.getTime() + 300_001); return { origin: "https://synthetic.invalid", keyId: "k1", configurationVersion: "v1", secretRef: "file:fmcc-atendevendeia-license-write-binding" }; };
    await expect(slow.service.registerWriteBinding(context, proof, { productId, sourceId: randomUUID(), subscriptionId: randomUUID(), generation: 1, sourceRef: "synthetic:binding" })).rejects.toThrow("atende_license_source_denied");
    expect(slow.repository.registerWriteBinding).not.toHaveBeenCalled();
  });

  it("defaults PSP execution off and never records a caller-submitted settlement", async () => {
    vi.stubEnv("FMCC_ATENDEVENDEIA_PAYMENT_READBACK_ENABLED", "false"); const { service, repository } = setup();
    await expect(service.observePayment(context, proof, { ...selector, observationId: randomUUID() })).rejects.toThrow("atende_license_source_denied");
    expect(repository.beginObservation).not.toHaveBeenCalled();
  });

  it("records ambiguity after an authenticated read error and does not retry the PSP", async () => {
    const read = vi.fn(async () => { throw new Error("synthetic-provider-error"); });
    const { service, repository, evidenceId } = setup({ enabled: true, readback: { read } });
    await service.observePayment(context, proof, { ...selector, observationId: randomUUID() });
    expect(read).toHaveBeenCalledOnce();
    expect(repository.finishObservation).toHaveBeenCalledWith(context, { ...selector, evidenceId }, "needs_attention", at);
  });
});

describe("native Asaas GET financial authority", () => {
  const payment = { id: expectation.paymentId, customer: expectation.providerCustomerRef, externalReference: invoiceId,
    value: 10, currency: "BRL", deleted: false, billingType: "PIX", status: "RECEIVED", refunds: [] };
  function adapter(body: unknown, status = 200) {
    const http = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
    const secrets = vi.fn(async () => "synthetic-provider-token-never-real");
    return { http, secrets, client: new AsaasAtendePaymentReadOnlyClient(secrets, http) };
  }
  it("attests only RECEIVED with the exact account, payer, payment, invoice and BRL amount", async () => {
    const { client, http, secrets } = adapter(payment);
    await expect(client.read(paymentScope, expectation)).resolves.toBe("settled_verified");
    expect(secrets).toHaveBeenCalledWith(paymentScope); expect(http).toHaveBeenCalledOnce();
    expect(http.mock.calls[0][0]).toBe("https://api.asaas.com/v3/payments/pay_synthetic");
    expect(http.mock.calls[0][1]).toMatchObject({ method: "GET", redirect: "error", cache: "no-store" });
    expect(http.mock.calls[0][1]).not.toHaveProperty("body");
  });
  it.each(["CONFIRMED", "RECEIVED_IN_CASH", "PARTIALLY_REFUNDED", "CHARGEBACK_REQUESTED", "UNKNOWN"])("does not turn %s into a settled grant source", async status => {
    await expect(adapter({ ...payment, status }).client.read(paymentScope, expectation)).resolves.toBe("needs_attention");
  });
  it.each([{ id: "pay_foreign" }, { customer: "cus_foreign" }, { externalReference: randomUUID() }, { value: 10.01 },
    { value: "10.00" }, { currency: "USD" }, { deleted: true }, { billingType: "UNKNOWN" }])("rejects mismatched payment evidence %j", async changed => {
    await expect(adapter({ ...payment, ...changed }).client.read(paymentScope, expectation)).rejects.toThrow("atende_license_source_denied");
  });
  it("invalidates disputes, partial refunds, wrong provider and oversized responses", async () => {
    for (const changed of [{ chargeback: {} }, { refunds: [{ value: 1 }] }]) {
      await expect(adapter({ ...payment, ...changed }).client.read(paymentScope, expectation)).resolves.toBe("needs_attention");
    }
    const { client, secrets } = adapter(payment);
    await expect(client.read({ ...paymentScope, provider: "other" as "asaas" }, expectation)).rejects.toThrow();
    expect(secrets).not.toHaveBeenCalled();
    await expect(adapter({ ...payment, oversized: "x".repeat(65_536) }).client.read(paymentScope, expectation)).rejects.toThrow("atende_license_source_denied");
  });
});
