import {describe,it,expect} from "vitest";
import {parseLifecycleJob,lifecycleJobBackoff,lifecycleRecoveryUuid} from "../src/domain/billing/atende-native-lifecycle-job";
import {uiId} from "./support/atende-license-ui-fixture";
const base={operationId:uiId(1),licenseId:uiId(2),runAt:"2027-01-01T00:00:00.000Z",expiresAt:"2027-02-01T00:00:00.000Z",approvalReference:"approval:schedule"};
describe("C06 lifecycle job intent",()=>{
 it("accepts only approved immutable operations and bounded windows",()=>{
  const input={...base,operation:{kind:"MIGRATION_PROOF",decisionId:uiId(3)}};
  expect(parseLifecycleJob(input)).toEqual(input);
  expect(()=>parseLifecycleJob({...input,tenantId:"foreign"})).toThrow();
  expect(()=>parseLifecycleJob({...input,expiresAt:"2028-01-01T00:00:00.000Z"})).toThrow();
  expect(()=>parseLifecycleJob({...input,operation:{kind:"CANCEL",decisionId:uiId(3)}})).toThrow();
  expect(()=>parseLifecycleJob({...input,operation:{...input.operation,proof:"fake"}})).toThrow();
 });
 it("never lets a scheduled suspension or reactivation refer to another license",()=>{
  const input={operationId:uiId(4),licenseId:base.licenseId,invoiceId:uiId(5),expectedRevision:2,policyId:"policy_test",policyVersion:1,approvalReference:"approval:contract"};
  expect(parseLifecycleJob({...base,operation:{kind:"SUSPEND",input}}).operation).toEqual({kind:"SUSPEND",input});
  expect(()=>parseLifecycleJob({...base,operation:{kind:"SUSPEND",input:{...input,licenseId:uiId(9)}}})).toThrow("lifecycle_job_scope_invalid");
  expect(()=>parseLifecycleJob({...base,operation:{kind:"RESTORATION",input:{...input,action:"REACTIVATE",consentReference:null}}})).toThrow();
  expect(parseLifecycleJob({...base,operation:{kind:"RESTORATION",input:{...input,action:"REACTIVATE",consentReference:"consent:customer"}}}).operation.kind).toBe("RESTORATION");
 });
 it("recovery is explicit, finite and excluded from renewal proof jobs",()=>{
  const input={...base,operation:{kind:"MIGRATION_PROOF",decisionId:uiId(3)},recoverExpired:true};
  expect(parseLifecycleJob(input)).toEqual(input);
  expect(()=>parseLifecycleJob({...input,recoverExpired:"true"})).toThrow();
  expect(()=>parseLifecycleJob({...input,operation:{kind:"RENEW_PROOF",decisionId:uiId(3)}})).toThrow("lifecycle_job_recovery_not_applicable");
  expect(lifecycleRecoveryUuid("a".repeat(64))).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
 });
 it("bounds rechecks and never loops immediately",()=>{
  expect(lifecycleJobBackoff(1)).toBe(900000);expect(lifecycleJobBackoff(12)).toBe(21600000);
 });
});
