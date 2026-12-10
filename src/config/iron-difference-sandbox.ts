// Historical difference-payment quotes are test fixtures, never a live #317 operation.
export function ironDifferenceSandboxEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (env.FMCC_IRON_DIFFERENCE_CHANGE_SANDBOX !== "true" ||
      !["test", "development"].includes(env.NODE_ENV ?? "")) return false;
  try {
    const db = new URL(env.DATABASE_URL ?? "");
    const names = env.NODE_ENV === "test" ? ["/fmcc", "/fmcc_billing_ci", "/fmcc_cross_ci"] : ["/fmcc_cross_ci"];
    return ["postgres:", "postgresql:"].includes(db.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(db.hostname) &&
      names.includes(db.pathname) && !db.search && !db.hash;
  } catch { return false; }
}
