import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ATENDE_LICENSE_CATALOG_CANONICAL, ATENDE_LICENSE_CATALOG_SHA256, ATENDE_LICENSE_CATALOG_VERSION, nativeAtendeCatalog } from "@/domain/billing/atende-license-catalog";

describe("immutable native AtendeVendeIA catalog", () => {
  it("pins the same exact published bytes and rights as the native T12 consumer", () => {
    const golden = readFileSync(new URL("../src/domain/billing/atende-license-catalog-v1.json", import.meta.url), "utf8");
    expect(golden).toBe(ATENDE_LICENSE_CATALOG_CANONICAL);
    expect(createHash("sha256").update(golden).digest("hex")).toBe(ATENDE_LICENSE_CATALOG_SHA256);
    const catalog = JSON.parse(golden);
    expect(catalog.product_code).toBe("ATENDEVENDEIA");
    expect(Object.keys(catalog.plans).sort()).toEqual(["BASIC", "PREMIUM", "PRO", "STANDARD"]);
    expect(["BASIC", "STANDARD", "PRO", "PREMIUM"].map(code => catalog.plans[code].limits.aiActionsPerMonth)).toEqual([500, 2000, 10000, 50000]);
    for (const code of Object.keys(catalog.plans)) expect(nativeAtendeCatalog(code, ATENDE_LICENSE_CATALOG_VERSION, ATENDE_LICENSE_CATALOG_SHA256)?.canonicalCatalog).toBe(golden);
  });

  it("denies an unknown plan, a mutated digest and an unsupported catalog without fallback", () => {
    expect(nativeAtendeCatalog("BASIC", "future.v2", ATENDE_LICENSE_CATALOG_SHA256)).toBeNull();
    expect(nativeAtendeCatalog("BASIC", ATENDE_LICENSE_CATALOG_VERSION, "0".repeat(64))).toBeNull();
    expect(nativeAtendeCatalog("toString", ATENDE_LICENSE_CATALOG_VERSION, ATENDE_LICENSE_CATALOG_SHA256)).toBeNull();
    expect(nativeAtendeCatalog("CUSTOM", ATENDE_LICENSE_CATALOG_VERSION, ATENDE_LICENSE_CATALOG_SHA256)).toBeNull();
  });
});
