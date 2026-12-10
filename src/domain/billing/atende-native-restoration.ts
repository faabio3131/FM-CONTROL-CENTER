import { ATENDE_LICENSE_PROOF_TTL_MS, deny, nativeFingerprint } from "./atende-native-license";
import type { AtendeCancellationSnapshot } from "./atende-native-lifecycle";
import {
  COMMAND_LICENSE_TRANSITION_SCHEMA, commandLicenseCanonicalJson, licenseExact, licenseHash, licenseId,
  licenseIso, licenseUuid, licenseVersion, sameCommandLicenseScope, parseCommandLicenseTransitionBody,
  type CommandLicenseTransitionRequest, type CommandLicenseScope,
} from "@/domain/integration/atendevendeia-license-contract";

export type RestorationAction = "REACTIVATE" | "REFUND_REVOKE";
const actionValid=(v:unknown):v is RestorationAction=>v==="REACTIVATE"||v==="REFUND_REVOKE";
const reference=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(v);
const revision=(v:unknown):v is number=>licenseVersion(v)&&v<2147483647;

export interface RestorationPolicyInput {
 action:RestorationAction;licenseId:string;policyId:string;expectedVersion:number;enabled:boolean;approvalReference:string;
}
export interface RestorationInput {
 action:RestorationAction;operationId:string;licenseId:string;invoiceId:string;expectedRevision:number;
 policyId:string;policyVersion:number;approvalReference:string;consentReference:string|null;
}
export function parseRestorationPolicy(v:unknown):RestorationPolicyInput {
 if(!licenseExact(v,["action","licenseId","policyId","expectedVersion","enabled","approvalReference"])||
 !actionValid(v.action)||!licenseUuid(v.licenseId)||!licenseId(v.policyId)||!Number.isSafeInteger(v.expectedVersion)||
 Number(v.expectedVersion)<0||Number(v.expectedVersion)>=2147483647||typeof v.enabled!=="boolean"||!reference(v.approvalReference))
 deny("restoration_policy_invalid",400);
 return v as unknown as RestorationPolicyInput;
}
export function parseRestoration(v:unknown):RestorationInput {
 if(!licenseExact(v,["action","operationId","licenseId","invoiceId","expectedRevision","policyId","policyVersion","approvalReference","consentReference"])||
 !actionValid(v.action)||!licenseUuid(v.operationId)||!licenseUuid(v.licenseId)||!licenseUuid(v.invoiceId)||!revision(v.expectedRevision)||
 !licenseId(v.policyId)||!revision(v.policyVersion)||!reference(v.approvalReference)||
 (v.action==="REACTIVATE"?!reference(v.consentReference):v.consentReference!==null))
 deny("restoration_terms_invalid",400);
 return v as unknown as RestorationInput;
}
export interface RestorationPolicy {
 action:RestorationAction;scope:CommandLicenseScope;licenseId:string;policyId:string;version:number;enabled:boolean;approvalReference:string;
}
export interface RestorationInvoice {
 scope:CommandLicenseScope;invoiceId:string;gatewayAccountId:string;paymentId:string;providerCustomerRef:string;
 amountMinor:number;currency:string;invoiceStatus:string;paymentStatus:string;subscriptionStatus:string;
 periodEnd:string;mappingId:string;competingCoverage:boolean;
}
export interface RestorationPredecessor {
 commandId:string;revision:number;projectionHash:string;action:"GRANT"|"MIGRATE_PLAN"|"SUSPEND"|"REACTIVATE";
 invoiceId:string;periodStart:string;periodEnd:string;receiptConfirmed:boolean;reviewRequired:boolean;
}
export interface RestorationTerms {
 input:RestorationInput;policy:RestorationPolicy;snapshot:AtendeCancellationSnapshot;
 predecessor:RestorationPredecessor;invoice:RestorationInvoice;
}
export interface RestorationObservation {
 scope:CommandLicenseScope;invoiceId:string;gatewayAccountId:string;paymentId:string;providerCustomerRef:string;
 amountMinor:number;currency:string;observationId:string;observedAt:string;
 outcome:"settled_verified"|"reversed_verified"|"unpaid_verified"|"needs_attention";
}
/** Only the exact suspended invoice may restore existing IDs. A reversal may
 * revoke only the latest applied paid window, never an unrelated historic invoice.
 * No new payment, proration, refund initiation or return from final cancellation. */
export function freezeRestoration(input:RestorationInput,policy:RestorationPolicy|null,snapshot:AtendeCancellationSnapshot,
 predecessor:RestorationPredecessor,invoice:RestorationInvoice):RestorationTerms {
 parseRestoration(input);
 if(!policy||!policy.enabled||policy.action!==input.action||policy.licenseId!==input.licenseId||
 policy.policyId!==input.policyId||policy.version!==input.policyVersion||!reference(policy.approvalReference)||
 !sameCommandLicenseScope(policy.scope,snapshot.scope))deny("restoration_policy_denied",403);
 if(snapshot.licenseId!==input.licenseId||snapshot.revision!==input.expectedRevision||snapshot.reviewRequired!==null||
 !licenseHash(snapshot.projectionHash)||!licenseIso(snapshot.periodStart)||!licenseIso(snapshot.periodEnd)||
 snapshot.periodStart>=snapshot.periodEnd||!licenseUuid(predecessor.commandId)||predecessor.revision!==snapshot.revision||
 predecessor.projectionHash!==snapshot.projectionHash||predecessor.receiptConfirmed!==true||predecessor.reviewRequired!==false||
 predecessor.periodStart!==snapshot.periodStart||predecessor.periodEnd!==snapshot.periodEnd)deny("restoration_predecessor_invalid");
 if(!sameCommandLicenseScope(invoice.scope,snapshot.scope)||invoice.invoiceId!==input.invoiceId||
 predecessor.invoiceId!==input.invoiceId||!licenseUuid(invoice.gatewayAccountId)||
 invoice.mappingId!==snapshot.planBinding.mapping_id||invoice.currency!=="BRL"||!Number.isSafeInteger(invoice.amountMinor)||invoice.amountMinor<=0||
 !/^pay_[A-Za-z0-9_-]{1,128}$/.test(invoice.paymentId)||!/^cus_[A-Za-z0-9_-]{1,128}$/.test(invoice.providerCustomerRef)||
 !licenseIso(invoice.periodEnd)||invoice.competingCoverage!==false)deny("restoration_invoice_denied");
 if(input.action==="REACTIVATE"){
  if(snapshot.status!=="PAST_DUE"||predecessor.action!=="SUSPEND"||invoice.subscriptionStatus!=="past_due"||
  invoice.invoiceStatus!=="paid"||invoice.paymentStatus!=="received"||invoice.periodEnd<=snapshot.periodEnd)
  deny("reactivation_terms_denied");
 }else{
  if(snapshot.status!=="ACTIVE"||!["GRANT","MIGRATE_PLAN","REACTIVATE"].includes(predecessor.action)||
  invoice.subscriptionStatus!=="active"||invoice.invoiceStatus!=="refunded"||invoice.paymentStatus!=="refunded"||
  invoice.periodEnd!==snapshot.periodEnd)deny("refund_revocation_terms_denied");
 }
 return structuredClone({input,policy,snapshot,predecessor,invoice});
}
export function buildRestoration(terms:RestorationTerms,observation:RestorationObservation|null,
 ids:{commandId:string;decisionId:string},now:Date):CommandLicenseTransitionRequest {
 if(!Number.isFinite(now.getTime())||nativeFingerprint(freezeRestoration(terms.input,terms.policy,terms.snapshot,terms.predecessor,terms.invoice))!==nativeFingerprint(terms))
 deny("restoration_terms_changed");
 const {input,snapshot,invoice}=terms,kind=input.action==="REACTIVATE"?"settled_verified":"reversed_verified";
 if(!observation||observation.outcome!==kind||!sameCommandLicenseScope(observation.scope,snapshot.scope)||
 observation.invoiceId!==invoice.invoiceId||observation.gatewayAccountId!==invoice.gatewayAccountId||observation.paymentId!==invoice.paymentId||
 observation.providerCustomerRef!==invoice.providerCustomerRef||observation.amountMinor!==invoice.amountMinor||observation.currency!==invoice.currency||
 !licenseUuid(observation.observationId)||!licenseIso(observation.observedAt)||observation.observedAt>now.toISOString()||
 now.getTime()-Date.parse(observation.observedAt)>ATENDE_LICENSE_PROOF_TTL_MS)deny("restoration_financial_evidence_denied");
 const reactivate=input.action==="REACTIVATE";
 if(reactivate&&(observation.observedAt<snapshot.periodEnd!||now.toISOString()>=invoice.periodEnd))deny("reactivation_window_invalid");
 if(!reactivate&&observation.observedAt<snapshot.periodStart!)deny("refund_revocation_window_invalid");
 const request:CommandLicenseTransitionRequest={
 schema_version:COMMAND_LICENSE_TRANSITION_SCHEMA,product_code:"ATENDEVENDEIA",action:input.action,
 command_id:ids.commandId,scope:snapshot.scope,license_id:snapshot.licenseId,revision:snapshot.revision+1,
 expected_revision:snapshot.revision,expected_projection_sha256:snapshot.projectionHash!,plan_binding:snapshot.planBinding,
 period_start:reactivate?snapshot.periodEnd!:snapshot.periodStart!,period_end:reactivate?invoice.periodEnd:snapshot.periodEnd!,
 effective_at:reactivate?snapshot.periodEnd!:observation.observedAt,decision_id:ids.decisionId,
 policy_id:input.policyId,policy_version:input.policyVersion,approval_reference:input.approvalReference,consent_reference:input.consentReference,
 financial_reference:{kind,invoice_id:invoice.invoiceId,observation_id:observation.observationId,observed_at:observation.observedAt}};
 return parseCommandLicenseTransitionBody(Buffer.from(commandLicenseCanonicalJson(request)));
}

export interface RestorationRetireInput {decisionId:string;licenseId:string;approvalReference:string;action:RestorationAction}
export function parseRestorationRetire(v:unknown):RestorationRetireInput{
 if(!licenseExact(v,["decisionId","licenseId","approvalReference","action"])||!licenseUuid(v.decisionId)||!licenseUuid(v.licenseId)||
 !reference(v.approvalReference)||!actionValid(v.action))deny("restoration_retirement_invalid",400);
 return v as unknown as RestorationRetireInput;
}
