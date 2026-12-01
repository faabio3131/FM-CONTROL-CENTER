import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { recordAuditEvent } from "@/application/audit/record-audit-event";
import {
  ConfigSecretForbiddenError,
  InvalidProductScopeError,
  InvalidProductSourceBindingError,
  InvalidSecretReferenceError,
  SourceRegistryService,
} from "@/application/integration/source-registry-service";
import { resolveTenantContext } from "@/application/security/resolve-tenant-context";
import type { SourceDefinition } from "@/domain/integration/contracts";
import {
  AuthenticationRequiredError,
  PermissionDeniedError,
  TenantScopeRequiredError,
} from "@/domain/security/tenant-context";
import { PostgresSourceRepository } from "@/infrastructure/integration/postgres-repositories";
import { PostgresProductRepository } from "@/infrastructure/products/postgres-product-repository";
import { ATENDE_LICENSE_SOURCE_TYPE, AtendeLicenseDenied, requireAtendeLicenseAuthority } from "@/domain/billing/atende-native-license";
import { StepUpRequiredError, verifyPasswordStepUp } from "@/application/security/password-step-up";

function publicSource(source: SourceDefinition) {
  const { secretRef, ...safe } = source;
  return {
    ...safe,
    hasSecretReference: Boolean(secretRef),
  };
}

function securityResponse(error: unknown) {
  if (error instanceof AuthenticationRequiredError) {
    return NextResponse.json(
      { error: error.message },
      { status: 401 },
    );
  }
  if (
    error instanceof TenantScopeRequiredError ||
    error instanceof PermissionDeniedError
    || error instanceof AtendeLicenseDenied || error instanceof StepUpRequiredError
  ) {
    return NextResponse.json(
      { error: error.message },
      { status: 403 },
    );
  }
  return null;
}

function service() {
  return new SourceRegistryService(
    new PostgresSourceRepository(),
    new PostgresProductRepository(),
  );
}

export async function GET() {
  try {
    const context = await resolveTenantContext(await headers());
    const sources = await service().list(context);
    return NextResponse.json(sources.map(publicSource));
  } catch (error) {
    const response = securityResponse(error);
    if (response) {
      return response;
    }
    throw error;
  }
}

export async function POST(request: Request) {
  try {
    const requestHeaders = await headers();
    const context = await resolveTenantContext(requestHeaders);
    const body = await request.json() as {
      productId?: unknown;
      name?: unknown;
      sourceType?: unknown;
      authoritativeDomain?: unknown;
      syncMode?: unknown;
      secretRef?: unknown;
      mappingVersion?: unknown;
      freshnessSeconds?: unknown;
      config?: unknown;
      password?: unknown;
    };
    if (
      typeof body.name !== "string" ||
      typeof body.sourceType !== "string" ||
      typeof body.authoritativeDomain !== "string"
    ) {
      return NextResponse.json(
        { error: "integration.source_definition_invalid" },
        { status: 400 },
      );
    }
    const nativeLicense = body.sourceType.trim() === ATENDE_LICENSE_SOURCE_TYPE;
    if (
      body.syncMode !== "pull" &&
      body.syncMode !== "webhook" &&
      body.syncMode !== "hybrid" &&
      !(body.syncMode === "push" && nativeLicense)
    ) {
      return NextResponse.json(
        { error: "integration.sync_mode_invalid" },
        { status: 400 },
      );
    }

    let proof;
    if (nativeLicense) {
      requireAtendeLicenseAuthority(context, false);
      if (typeof body.password !== "string") throw new StepUpRequiredError();
      proof = await verifyPasswordStepUp(requestHeaders, body.password);
      if (proof.userId !== context.userId) throw new StepUpRequiredError();
      await recordAuditEvent(context, { action: "atende.license.source_registration_requested", resourceType: "integration_source",
        resourceId: typeof body.productId === "string" ? body.productId : undefined, result: "allowed",
        metadata: { sourceType: ATENDE_LICENSE_SOURCE_TYPE } });
    }
    const source = await service().register(context, {
      productId:
        typeof body.productId === "string"
          ? body.productId
          : undefined,
      name: body.name,
      sourceType: body.sourceType,
      authoritativeDomain: body.authoritativeDomain,
      syncMode: body.syncMode,
      secretRef:
        typeof body.secretRef === "string"
          ? body.secretRef
          : undefined,
      mappingVersion:
        typeof body.mappingVersion === "string"
          ? body.mappingVersion
          : undefined,
      freshnessSeconds:
        typeof body.freshnessSeconds === "number"
          ? body.freshnessSeconds
          : undefined,
      config:
        body.config &&
        typeof body.config === "object" &&
        !Array.isArray(body.config)
          ? body.config as Record<string, unknown>
          : undefined,
    }, proof);

    await recordAuditEvent(context, {
      action: "integration.source.registered",
      resourceType: "integration_source",
      resourceId: source.id,
      result: "success",
      metadata: {
        productId: source.productId,
        sourceType: source.sourceType,
        authoritativeDomain: source.authoritativeDomain,
        syncMode: source.syncMode,
      },
    });

    return NextResponse.json(
      publicSource(source),
      { status: 201 },
    );
  } catch (error) {
    const response = securityResponse(error);
    if (response) {
      return response;
    }
    if (
      error instanceof InvalidSecretReferenceError ||
      error instanceof ConfigSecretForbiddenError ||
      error instanceof InvalidProductScopeError ||
      error instanceof InvalidProductSourceBindingError
    ) {
      return NextResponse.json(
        { error: error.message },
        { status: 400 },
      );
    }
    throw error;
  }
}
