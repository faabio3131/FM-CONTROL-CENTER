import { describe, expect, it, vi } from "vitest";
const query = vi.hoisted(() => vi.fn());
vi.mock("@/infrastructure/db/client", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: query }) }) }) } }));
import { PostgresProductRepository } from "@/infrastructure/products/postgres-product-repository";

describe("Product status is a fail-closed authority", () => {
  it.each(["inactive", "unknown", "disabled", "ACTIVE", "", null])("does not promote persisted status %s to active", async status => {
    query.mockResolvedValue([{ id: "product", tenantId: "tenant", name: "Atende", slug: "atendevendeia", status }]);
    expect((await new PostgresProductRepository().findById("tenant", "product"))?.status).toBe("inactive");
  });
  it("retains an explicitly active product", async () => {
    query.mockResolvedValue([{ id: "product", tenantId: "tenant", name: "Atende", slug: "atendevendeia", status: "active" }]);
    expect((await new PostgresProductRepository().findById("tenant", "product"))?.status).toBe("active");
  });
});
