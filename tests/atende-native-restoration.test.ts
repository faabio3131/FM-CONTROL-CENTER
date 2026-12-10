import {describe,it,expect} from "vitest";
import {buildRestoration,freezeRestoration,parseRestoration,parseRestorationPolicy,type RestorationInput,type RestorationPolicy,type RestorationInvoice,type RestorationObservation,type RestorationPredecessor} from "../src/domain/billing/atende-native-restoration";
import type {AtendeCancellationSnapshot} from "../src/domain/billing/atende-native-lifecycle";
import {uiCommand,uiId} from "./support/atende-license-ui-fixture";
const scope=uiCommand().receiverHandoff.scope,planBinding=uiCommand().receiverHandoff.planBinding;
const at=new Date("2027-01-08T00:00:00.000Z"),start="2026-12-01T00:00:00.000Z",end="2027-01-01T00:00:00.000Z",next="2027-02-01T00:00:00.000Z";
const ids={commandId:uiId(71),decisionId:uiId(72)};
function fixture(action:RestorationInput["action"]){
 const reactivate=action==="REACTIVATE";
 const input:RestorationInput={action,operationId:uiId(73),licenseId:uiId(11),invoiceId:uiId(74),expectedRevision:2,
 policyId:"approved_restore",policyVersion:1,approvalReference:"approval:restore",consentReference:reactivate?"consent:customer":null};
 const policy:RestorationPolicy={action,scope,licenseId:input.licenseId,policyId:input.policyId,version:1,enabled:true,approvalReference:"approval:policy"};
 const snapshot:AtendeCancellationSnapshot={scope,licenseId:input.licenseId,revision:2,projectionHash:"a".repeat(64),planBinding,periodStart:start,periodEnd:end,status:reactivate?"PAST_DUE":"ACTIVE",reviewRequired:null};
 const predecessor:RestorationPredecessor={commandId:uiId(75),revision:2,projectionHash:snapshot.projectionHash!,action:reactivate?"SUSPEND":"GRANT",
 invoiceId:input.invoiceId,periodStart:start,periodEnd:end,receiptConfirmed:true,reviewRequired:false};
 const invoice:RestorationInvoice={scope,invoiceId:input.invoiceId,gatewayAccountId:uiId(76),paymentId:"pay_test",providerCustomerRef:"cus_test",
 amountMinor:14990,currency:"BRL",invoiceStatus:reactivate?"paid":"refunded",paymentStatus:reactivate?"received":"refunded",
 subscriptionStatus:reactivate?"past_due":"active",periodEnd:reactivate?next:end,mappingId:planBinding.mapping_id,competingCoverage:false};
 const observation:RestorationObservation={scope,invoiceId:invoice.invoiceId,gatewayAccountId:invoice.gatewayAccountId,paymentId:invoice.paymentId,
 providerCustomerRef:invoice.providerCustomerRef,amountMinor:invoice.amountMinor,currency:"BRL",observationId:uiId(77),observedAt:at.toISOString(),outcome:reactivate?"settled_verified":"reversed_verified"};
 return {input,policy,snapshot,predecessor,invoice,observation};
}
describe("C06 REACTIVATE and REFUND_REVOKE admission",()=>{
 for(const action of ["REACTIVATE","REFUND_REVOKE"] as const){
  it(action+" emits exact revision and financial reference without changing plan or IDs",()=>{
   const f=fixture(action),terms=freezeRestoration(f.input,f.policy,f.snapshot,f.predecessor,f.invoice);
   const cmd=buildRestoration(terms,f.observation,ids,at);
   expect(cmd).toMatchObject({action,scope,license_id:f.input.licenseId,revision:3,expected_revision:2,plan_binding:planBinding,
   period_start:action==="REACTIVATE"?end:start,period_end:action==="REACTIVATE"?next:end,financial_reference:{kind:f.observation.outcome,invoice_id:f.invoice.invoiceId}});
   expect(buildRestoration(terms,f.observation,ids,new Date(at.getTime()+1))).toEqual(cmd);
  });
  it(action+" denies unapproved policy, cancelled license, invalid predecessor or unrelated invoice",()=>{
   const f=fixture(action);
   for(const p of [null,{...f.policy,enabled:false},{...f.policy,version:2},{...f.policy,scope:{...scope,local_tenant_id:"foreign"}}])
    expect(()=>freezeRestoration(f.input,p,f.snapshot,f.predecessor,f.invoice)).toThrow("restoration_policy_denied");
   for(const s of [{...f.snapshot,status:"CANCELLED"},{...f.snapshot,revision:3},{...f.snapshot,reviewRequired:"diverged"}])
    expect(()=>freezeRestoration(f.input,f.policy,s,f.predecessor,f.invoice)).toThrow();
   for(const p of [{...f.predecessor,receiptConfirmed:false},{...f.predecessor,invoiceId:uiId(90)},{...f.predecessor,projectionHash:"f".repeat(64)}])
    expect(()=>freezeRestoration(f.input,f.policy,f.snapshot,p,f.invoice)).toThrow();
   for(const i of [{...f.invoice,competingCoverage:true},{...f.invoice,mappingId:uiId(90)},{...f.invoice,paymentStatus:"pending"},
    {...f.invoice,scope:{...scope,local_tenant_id:"foreign"}}])
    expect(()=>freezeRestoration(f.input,f.policy,f.snapshot,f.predecessor,i)).toThrow();
  });
  it(action+" denies stale, wrong or absent provider evidence and user supplied amounts",()=>{
   const f=fixture(action),terms=freezeRestoration(f.input,f.policy,f.snapshot,f.predecessor,f.invoice);
   for(const o of [null,{...f.observation,outcome:"needs_attention" as const},{...f.observation,amountMinor:1},{...f.observation,paymentId:"pay_other"},
    {...f.observation,observedAt:new Date(at.getTime()+1).toISOString()}])
    expect(()=>buildRestoration(terms,o,ids,at)).toThrow("restoration_financial_evidence_denied");
   expect(()=>buildRestoration(terms,f.observation,ids,new Date(at.getTime()+300001))).toThrow("restoration_financial_evidence_denied");
   expect(()=>parseRestoration({...f.input,amountMinor:1})).toThrow();
   expect(()=>parseRestorationPolicy({action,licenseId:f.input.licenseId,policyId:f.input.policyId,expectedVersion:0,enabled:true,approvalReference:"approval:policy",automatic:true})).toThrow();
  });
 }
 it("reactivation requires consent, an unexpired new window and the suspended invoice",()=>{
  const f=fixture("REACTIVATE");
  expect(()=>parseRestoration({...f.input,consentReference:null})).toThrow();
  const terms=freezeRestoration(f.input,f.policy,f.snapshot,f.predecessor,{...f.invoice,periodEnd:"2027-01-07T00:00:00.000Z"});
  expect(()=>buildRestoration(terms,f.observation,ids,at)).toThrow("reactivation_window_invalid");
 });
 it("refund revocation requires a confirmed full reversal of the latest paid period, not an instruction to refund",()=>{
  const f=fixture("REFUND_REVOKE");
  expect(()=>freezeRestoration(f.input,f.policy,f.snapshot,f.predecessor,{...f.invoice,paymentStatus:"received"})).toThrow("refund_revocation_terms_denied");
  expect(()=>freezeRestoration(f.input,f.policy,f.snapshot,f.predecessor,{...f.invoice,periodEnd:next})).toThrow("refund_revocation_terms_denied");
 });
});
