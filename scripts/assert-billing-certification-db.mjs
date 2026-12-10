// Reject all targets other than the declared disposable PostgreSQL certification DB.
export function assertBillingCertificationDatabase(env = process.env) {
  let target;
  try { target = new URL(env.DATABASE_URL ?? ""); }
  catch { throw new Error("BILLING_CERTIFICATION_DISPOSABLE_DATABASE_REQUIRED"); }
  if (env.NODE_ENV !== "test" || env.FMCC_BILLING_CERTIFICATION_DB !== "YES" ||
      !["postgres:", "postgresql:"].includes(target.protocol) ||
      !["localhost","127.0.0.1","[::1]"].includes(target.hostname) ||
      target.pathname !== "/fmcc_billing_ci" || target.username !== "fmcc_restore_test" ||
      target.search || target.hash) {
    throw new Error("BILLING_CERTIFICATION_DISPOSABLE_DATABASE_REQUIRED");
  }
}
