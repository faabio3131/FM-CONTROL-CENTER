import {describe,expect,it} from "vitest";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {CancellationPanel} from "../src/app/dashboard/products/[productId]/billing/licenses/cancellation-panel";
import {buildAtendeCancellation,parseAtendeCancellation,parseAtendeCancellationPolicy,type AtendeCancellationSnapshot} from "../src/domain/billing/atende-native-lifecycle";
import {commandActions,readAtendeLicenseView} from "../src/app/dashboard/products/[productId]/billing/licenses/license-view";
import {licenseUiFixture,uiCommand,uiId,uiNow} from "./support/atende-license-ui-fixture";
const scope=uiCommand().receiverHandoff.scope,planBinding=uiCommand().receiverHandoff.planBinding;
const input={operationId:uiId(30),licenseId:uiId(11),expectedRevision:1,effectiveAt:"2027-01-01T12:00:00.000Z",
  policyId:"end_coverage",policyVersion:1,approvalReference:"approval/test",consentReference:"consent/test"};
const policy={policy_id:input.policyId,version:1,enabled:true,approval_reference:"approval/policy"};
const snapshot:AtendeCancellationSnapshot={scope,licenseId:input.licenseId,revision:1,projectionHash:"a".repeat(64),planBinding,
  periodStart:"2026-12-01T12:00:00.000Z",periodEnd:input.effectiveAt,status:"ACTIVE",reviewRequired:null};
const ids={commandId:uiId(31),decisionId:uiId(32)};
describe("C06 explicit contractual cancellation",()=>{
  it("builds one immutable next revision without financial references",()=>{
    const command=buildAtendeCancellation(parseAtendeCancellation(input),policy,snapshot,ids);
    expect(command).toMatchObject({action:"CANCEL",revision:2,expected_revision:1,financial_reference:null,
      effective_at:input.effectiveAt,consent_reference:input.consentReference,policy_version:1});
    expect(command).not.toHaveProperty("settlement_reference");
  });
  it("rejects a missing/disabled/stale policy, foreign license, premature effect and ambiguous predecessor",()=>{
    for(const p of [null,{...policy,enabled:false},{...policy,version:2}])expect(()=>buildAtendeCancellation(input,p,snapshot,ids)).toThrow();
    for(const s of [{...snapshot,licenseId:uiId(99)},{...snapshot,revision:2},{...snapshot,status:"CANCELLED"},{...snapshot,reviewRequired:"diverged"},{...snapshot,projectionHash:null}])
      expect(()=>buildAtendeCancellation(input,policy,s,ids)).toThrow();
    expect(()=>buildAtendeCancellation({...input,effectiveAt:"2027-01-01T11:59:59.999Z"},policy,snapshot,ids)).toThrow();
    expect(()=>parseAtendeCancellation({...input,financialReference:{kind:"settled_verified"}})).toThrow();
    expect(()=>parseAtendeCancellation({...input,consentReference:""})).toThrow();
    expect(()=>parseAtendeCancellationPolicy({licenseId:input.licenseId,policyId:input.policyId,expectedVersion:0,enabled:"true",approvalReference:"approval/test"})).toThrow();
  });
  it("keeps scheduled commands in the same queue but never dispatches before due or with flag off",()=>{
    const view=licenseUiFixture(),c={...uiCommand(),invoice_id:null,lifecycleAction:"CANCEL" as const,effectiveAt:input.effectiveAt,next_apply_at:input.effectiveAt};
    view.commands=[c];view.capabilities.cancellationEnabled=true;
    expect(readAtendeLicenseView(view).commands[0].invoice_id).toBeNull();
    expect(commandActions(view,c,true,uiNow)).toEqual([]);
    expect(commandActions(view,c,true,Date.parse(input.effectiveAt))).toEqual(["dispatch"]);
    view.capabilities.cancellationEnabled=false;
    expect(commandActions(view,c,true,Date.parse(input.effectiveAt))).toEqual([]);
    expect(commandActions(view,{...c,state:"unknown"},true,Date.parse(input.effectiveAt))).toEqual(["reconcile"]);
  });
  it("never exposes the policy or schedule form without the capability and authority",()=>{
    const view=licenseUiFixture();view.lifecycle.bindings=[{id:input.licenseId,local_tenant_id:"tenant-ui",last_revision:1,
      period_end:input.effectiveAt,lifecycle_status:"ACTIVE",review_required:null,policy_id:null,version:null,enabled:null,approval_reference:null}];
    const render=(canWrite:boolean)=>renderToStaticMarkup(createElement(CancellationPanel,{productId:uiId(1),view,canWrite,locked:false,onRefresh:async()=>{}}));
    expect(render(true)).not.toContain("Revisar operação contratual");
    view.capabilities.cancellationEnabled=true;
    expect(render(false)).not.toContain("Revisar operação contratual");
    expect(render(true)).toContain("Revisar operação contratual");
    view.lifecycle.truncated=true;expect(render(true)).not.toContain("Revisar operação contratual");
  });
});
