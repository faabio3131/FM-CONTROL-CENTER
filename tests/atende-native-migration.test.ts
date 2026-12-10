import { describe, expect, it } from "vitest";
import { buildAtendeMigration,freezeAtendeMigration,parseAtendeMigration,parseAtendeMigrationPolicy,
  type AtendeMigrationOffer,type AtendeMigrationPolicy,type AtendeMigrationInvoice,type AtendeMigrationObservation } from "../src/domain/billing/atende-native-migration";
import { nativeFingerprint } from "../src/domain/billing/atende-native-license";
import type { AtendeCancellationSnapshot } from "../src/domain/billing/atende-native-lifecycle";
import { uiCommand,uiId } from "./support/atende-license-ui-fixture";
const scope=uiCommand().receiverHandoff.scope,oldPlan=uiCommand().receiverHandoff.planBinding;
const start="2027-01-01T00:00:00.000Z",end="2027-02-01T00:00:00.000Z",at=new Date(start);
const snapshot:AtendeCancellationSnapshot={scope,licenseId:uiId(11),revision:1,projectionHash:"a".repeat(64),
  planBinding:oldPlan,periodStart:"2026-12-01T00:00:00.000Z",periodEnd:start,status:"ACTIVE",reviewRequired:null};
const offer:AtendeMigrationOffer={planBinding:{...oldPlan,mapping_id:uiId(40),commercial_plan_code:"PREMIUM_R1",local_plan_code:oldPlan.local_plan_code==="PREMIUM"?"BASIC":"PREMIUM"},
  planId:uiId(41),amountMinor:29990,currency:"BRL",interval:"monthly",name:"Premium R1"};
const input={operationId:uiId(42),licenseId:snapshot.licenseId,expectedRevision:1,targetMappingId:offer.planBinding.mapping_id,periodEnd:end,
  policyId:"migration_next_cycle",policyVersion:1,approvalReference:"approval:migrate",consentReference:"consent:customer"};
const policy:AtendeMigrationPolicy={productCode:"ATENDEVENDEIA",action:"MIGRATE_PLAN",mode:"NEXT_CYCLE",scope,licenseId:snapshot.licenseId,
  policyId:input.policyId,version:1,enabled:true,approvalReference:"approval:policy",sourceMappingId:oldPlan.mapping_id,
  targetMappingId:input.targetMappingId,targetOfferSha256:nativeFingerprint(offer)};
const terms=freezeAtendeMigration(input,policy,snapshot,offer,new Date("2026-12-02T00:00:00.000Z"));
const invoice:AtendeMigrationInvoice={scope,invoiceId:uiId(43),gatewayAccountId:uiId(44),provider:"asaas",environment:"production",
  paymentId:"pay_synthetic",providerCustomerRef:"cus_synthetic",amountMinor:offer.amountMinor,currency:"BRL",invoiceStatus:"paid",paymentStatus:"received",
  subscriptionStatus:"active",periodEnd:end,targetMappingId:input.targetMappingId,competingInvoice:false};
const observation:AtendeMigrationObservation={scope,invoiceId:invoice.invoiceId,gatewayAccountId:invoice.gatewayAccountId,paymentId:invoice.paymentId,
  providerCustomerRef:invoice.providerCustomerRef,amountMinor:invoice.amountMinor,currency:"BRL",observationId:uiId(45),observedAt:start,outcome:"settled_verified"};
const ids={commandId:uiId(46),decisionId:uiId(47)};
describe("C06 MIGRATE_PLAN native next-cycle admission",()=>{
  it("freezes exact destination offer, immutable predecessor and contiguous paid window",()=>{
    expect(terms).toMatchObject({periodStart:start,periodEnd:end,amountMinor:29990,currency:"BRL"});
    expect(buildAtendeMigration(terms,invoice,observation,ids,at)).toMatchObject({action:"MIGRATE_PLAN",scope,license_id:input.licenseId,revision:2,
      expected_revision:1,expected_projection_sha256:snapshot.projectionHash,plan_binding:offer.planBinding,period_start:start,period_end:end,
      effective_at:start,consent_reference:input.consentReference,financial_reference:{kind:"settled_verified",invoice_id:invoice.invoiceId,observation_id:observation.observationId,observed_at:start}});
    expect(buildAtendeMigration(terms,invoice,observation,ids,new Date(at.getTime()+1000))).toEqual(buildAtendeMigration(terms,invoice,observation,ids,at));
  });
  it("requires explicitly authorized target and rejects changes to price, revision, scope and policy",()=>{
    for(const p of [null,{...policy,enabled:false},{...policy,version:2},{...policy,scope:{...scope,local_tenant_id:"foreign"}},{...policy,targetOfferSha256:"f".repeat(64)}])
      expect(()=>freezeAtendeMigration(input,p,snapshot,offer,at)).toThrow("migration_policy_denied");
    expect(()=>freezeAtendeMigration(input,policy,snapshot,{...offer,amountMinor:1},at)).toThrow("migration_policy_denied");
    expect(()=>freezeAtendeMigration(input,policy,snapshot,{...offer,planBinding:{...offer.planBinding,local_plan_code:oldPlan.local_plan_code}},at)).toThrow("migration_offer_invalid");
    for(const s of [{...snapshot,status:"PAST_DUE"},{...snapshot,revision:2},{...snapshot,reviewRequired:"diverged"},{...snapshot,projectionHash:null}])
      expect(()=>freezeAtendeMigration(input,policy,s,offer,at)).toThrow("migration_predecessor_invalid");
  });
  it("cannot grant the new plan before renewal, after expiry, or with a gap",()=>{
    expect(()=>buildAtendeMigration(terms,invoice,observation,ids,new Date(at.getTime()-1))).toThrow("migration_not_due");
    expect(()=>buildAtendeMigration(terms,invoice,observation,ids,new Date(end))).toThrow("migration_predecessor_invalid");
    expect(()=>buildAtendeMigration({...terms,periodStart:"2027-01-02T00:00:00.000Z"},invoice,observation,ids,at)).toThrow("migration_terms_changed");
  });
  it("rejects competing, wrong-offer, unpaid or cross-tenant invoices",()=>{
    for(const i of [{...invoice,competingInvoice:true},{...invoice,amountMinor:1},{...invoice,targetMappingId:uiId(90)},
      {...invoice,invoiceStatus:"pending"},{...invoice,paymentStatus:"refunded"},{...invoice,scope:{...scope,command_tenant_id:"foreign"}}])
      expect(()=>buildAtendeMigration(terms,i,observation,ids,at)).toThrow("migration_invoice_denied");
  });
  it("requires fresh exact financial evidence, never caller supplied proof",()=>{
    for(const o of [null,{...observation,outcome:"unpaid_verified" as const},{...observation,amountMinor:1},{...observation,paymentId:"pay_other"},
      {...observation,invoiceId:uiId(90)},{...observation,scope:{...scope,local_tenant_id:"foreign"}},{...observation,observedAt:new Date(at.getTime()+1).toISOString()}])
      expect(()=>buildAtendeMigration(terms,invoice,o,ids,at)).toThrow("migration_financial_evidence_denied");
    expect(()=>buildAtendeMigration(terms,invoice,observation,ids,new Date(at.getTime()+300001))).toThrow("migration_financial_evidence_denied");
    for(const extra of [{amountMinor:1},{financialReference:observation},{periodStart:start},{planBinding:offer.planBinding},{effectiveAt:start}])
      expect(()=>parseAtendeMigration({...input,...extra})).toThrow("migration_terms_invalid");
    expect(()=>parseAtendeMigration({...input,consentReference:""})).toThrow("migration_terms_invalid");
    expect(()=>parseAtendeMigrationPolicy({licenseId:input.licenseId,policyId:input.policyId,expectedVersion:0,enabled:true,targetMappingId:input.targetMappingId,approvalReference:"approval:policy",mode:"IMMEDIATE"})).toThrow("migration_policy_invalid");
  });
});
