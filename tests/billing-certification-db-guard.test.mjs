import test from "node:test";
import assert from "node:assert/strict";
import { assertBillingCertificationDatabase } from "../scripts/assert-billing-certification-db.mjs";
test("billing certification rejects production, non-local DB, wrong database and missing opt-in", () => {
  const allowed={NODE_ENV:"test",FMCC_BILLING_CERTIFICATION_DB:"YES",DATABASE_URL:"postgresql://fmcc_restore_test@127.0.0.1/fmcc_billing_ci"};
  assert.doesNotThrow(()=>assertBillingCertificationDatabase(allowed));
  for(const patch of [{NODE_ENV:"production"},{FMCC_BILLING_CERTIFICATION_DB:""},{DATABASE_URL:"postgresql://fmcc_restore_test@db.example.invalid/fmcc_billing_ci"},{DATABASE_URL:"postgresql://fmcc_restore_test@localhost/fmcc"},{DATABASE_URL:"postgresql://fmcc_restore_test@localhost/fmcc_billing_ci?host=example.invalid"}]) {
    assert.throws(()=>assertBillingCertificationDatabase({...allowed,...patch}), /DISPOSABLE_DATABASE_REQUIRED/);
  }
});
