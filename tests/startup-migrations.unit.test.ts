import { describe, expect, it, vi } from "vitest";
import { startupMigrationsEnabled } from "@/config/startup-migrations";

describe("startup migration gate", () => {
  it("habilita apenas com valor literal true", () => {
    expect(startupMigrationsEnabled("true")).toBe(true);
    expect(startupMigrationsEnabled("false")).toBe(false);
    expect(startupMigrationsEnabled("TRUE")).toBe(false);
    expect(startupMigrationsEnabled(undefined)).toBe(false);
  });
});

const migration = vi.hoisted(() => vi.fn());
vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate: migration }));
vi.mock("@/infrastructure/db/client", () => ({ db: {} }));
vi.mock("@/infrastructure/observability/logger", () => ({ logEvent: vi.fn() }));
it("shares an active migration attempt and permits an explicit retry after failure", async () => {
  const { runStartupMigrations } = await import("@/infrastructure/db/migrate");
  migration.mockRejectedValueOnce(new Error("database unavailable")).mockResolvedValueOnce(undefined);
  const first = runStartupMigrations();
  expect(runStartupMigrations()).toBe(first);
  await expect(first).rejects.toThrow("database unavailable");
  await expect(runStartupMigrations()).resolves.toBeUndefined();
  expect(migration).toHaveBeenCalledTimes(2);
  await runStartupMigrations();
  expect(migration).toHaveBeenCalledTimes(2);
});
