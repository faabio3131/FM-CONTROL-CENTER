import { ATENDE_LICENSE_PROOF_TTL_MS, ATENDE_T12_SHA256, ATENDE_T12_VERSION, deny, nativeFingerprint } from "./atende-native-license";
import type { AtendeCancellationSnapshot } from "./atende-native-lifecycle";
import {
  COMMAND_LICENSE_TRANSITION_SCHEMA, commandLicenseCanonicalJson, isCommandLicensePlanBinding, licenseExact,
  licenseHash, licenseId, licenseIso, licenseObject, licenseUuid, licenseVersion, parseCommandLicenseTransitionBody,
  sameCommandLicenseScope, type CommandLicensePlanBinding, type CommandLicenseScope, type CommandLicenseTransitionRequest,
} from "@/domain/integration/atendevendeia-license-contract";

const reference = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(v);
const revision = (v: unknown): v is number => licenseVersion(v) && v < 2147483647;
export interface AtendeMigrationPolicyInput {
  licenseId:string; policyId:string; expectedVersion:number; enabled:boolean; targetMappingId:string; approvalReference:string;
}
export interface AtendeMigrationInput {
  operationId:string; licenseId:string; expectedRevision:number; targetMappingId:string; periodEnd:string;
  policyId:string; policyVersion:number; approvalReference:string; consentReference:string;
}
export function parseAtendeMigrationPolicy(value:unknown):AtendeMigrationPolicyInput {
  if(!licenseExact(value,["licenseId","policyId","expectedVersion","enabled","targetMappingId","approvalReference"])||
    !licenseUuid(value.licenseId)||!licenseId(value.policyId)||!Number.isSafeInteger(value.expectedVersion)||
    Number(value.expectedVersion)<0||Number(value.expectedVersion)>=2147483647||typeof value.enabled!=="boolean"||
    !licenseUuid(value.targetMappingId)||!reference(value.approvalReference))deny("migration_policy_invalid",400);
  return value as unknown as AtendeMigrationPolicyInput;
}
export function parseAtendeMigration(value:unknown):AtendeMigrationInput {
  if(!licenseObject(value)||!licenseExact(value,["operationId","licenseId","expectedRevision","targetMappingId","periodEnd","policyId","policyVersion","approvalReference","consentReference"])||
    !licenseUuid(value.operationId)||!licenseUuid(value.licenseId)||!revision(value.expectedRevision)||!licenseUuid(value.targetMappingId)||
    !licenseIso(value.periodEnd)||!licenseId(value.policyId)||!revision(value.policyVersion)||!reference(value.approvalReference)||!reference(value.consentReference))
    deny("migration_terms_invalid",400);
  return value as unknown as AtendeMigrationInput;
}
export interface AtendeMigrationOffer {
  planBinding:CommandLicensePlanBinding; planId:string; amountMinor:number; currency:"BRL"; interval:string; name:string;
}
export interface AtendeMigrationPolicy {
  productCode:"ATENDEVENDEIA"; action:"MIGRATE_PLAN"; mode:"NEXT_CYCLE"; scope:CommandLicenseScope;
  licenseId:string; policyId:string; version:number; enabled:boolean; approvalReference:string;
  sourceMappingId:string; targetMappingId:string; targetOfferSha256:string;
}
export interface AtendeMigrationTerms {
  input:AtendeMigrationInput; snapshot:AtendeCancellationSnapshot; target:AtendeMigrationOffer;
  policy:AtendeMigrationPolicy; periodStart:string; periodEnd:string; amountMinor:number; currency:"BRL";
}
/** Next-cycle migration only. The existing receiver contract requires a contiguous
 * paid destination window. No inferred proration, immediate upgrade or charge. */
export function freezeAtendeMigration(input:AtendeMigrationInput,policy:AtendeMigrationPolicy|null,
  snapshot:AtendeCancellationSnapshot,offer:AtendeMigrationOffer,now:Date):AtendeMigrationTerms {
  parseAtendeMigration(input);
  if(!Number.isFinite(now.getTime()))deny("migration_clock_invalid");
  if(snapshot.licenseId!==input.licenseId||snapshot.revision!==input.expectedRevision||snapshot.status!=="ACTIVE"||
    snapshot.reviewRequired!==null||!licenseHash(snapshot.projectionHash)||!licenseIso(snapshot.periodStart)||
    !licenseIso(snapshot.periodEnd)||snapshot.periodStart>=snapshot.periodEnd||snapshot.periodStart>now.toISOString()||
    input.periodEnd<=snapshot.periodEnd||input.periodEnd<=now.toISOString())deny("migration_predecessor_invalid");
  if(!isCommandLicensePlanBinding(offer.planBinding)||!licenseUuid(offer.planId)||offer.planBinding.mapping_id!==input.targetMappingId||
    offer.planBinding.mapping_id===snapshot.planBinding.mapping_id||offer.planBinding.local_plan_code===snapshot.planBinding.local_plan_code||
    offer.planBinding.catalog_version!==ATENDE_T12_VERSION||offer.planBinding.catalog_sha256!==ATENDE_T12_SHA256||
    !Number.isSafeInteger(offer.amountMinor)||offer.amountMinor<=0||offer.currency!=="BRL"||
    !["monthly","annual"].includes(offer.interval)||!offer.name.trim())deny("migration_offer_invalid");
  if(!policy||policy.productCode!=="ATENDEVENDEIA"||policy.action!=="MIGRATE_PLAN"||policy.mode!=="NEXT_CYCLE"||!policy.enabled||
    policy.licenseId!==input.licenseId||!sameCommandLicenseScope(policy.scope,snapshot.scope)||
    policy.policyId!==input.policyId||policy.version!==input.policyVersion||!reference(policy.approvalReference)||
    policy.sourceMappingId!==snapshot.planBinding.mapping_id||policy.targetMappingId!==input.targetMappingId||
    policy.targetOfferSha256!==nativeFingerprint(offer))deny("migration_policy_denied",403);
  return {input:{...input},snapshot:structuredClone(snapshot),target:structuredClone(offer),policy:structuredClone(policy),
    periodStart:snapshot.periodEnd,periodEnd:input.periodEnd,amountMinor:offer.amountMinor,currency:"BRL"};
}
export interface AtendeMigrationInvoice {
  scope:CommandLicenseScope; invoiceId:string; gatewayAccountId:string; provider:"asaas"; environment:"production";
  paymentId:string; providerCustomerRef:string; amountMinor:number; currency:"BRL"; invoiceStatus:string;
  paymentStatus:string; subscriptionStatus:string; periodEnd:string; targetMappingId:string; competingInvoice:boolean;
}
export interface AtendeMigrationObservation {
  scope:CommandLicenseScope; invoiceId:string; gatewayAccountId:string; paymentId:string; providerCustomerRef:string;
  amountMinor:number; currency:"BRL"; observationId:string; observedAt:string;
  outcome:"settled_verified"|"unpaid_verified"|"reversed_verified"|"needs_attention";
}
export function buildAtendeMigration(terms:AtendeMigrationTerms,invoice:AtendeMigrationInvoice,observation:AtendeMigrationObservation|null,
  ids:{commandId:string;decisionId:string},now:Date):CommandLicenseTransitionRequest {
  const expected=freezeAtendeMigration(terms.input,terms.policy,terms.snapshot,terms.target,now);
  if(nativeFingerprint(expected)!==nativeFingerprint(terms))deny("migration_terms_changed");
  const {input,snapshot,target,periodStart,periodEnd}=terms;
  if(now.toISOString()<periodStart)deny("migration_not_due");
  if(!sameCommandLicenseScope(invoice.scope,snapshot.scope)||!licenseUuid(invoice.invoiceId)||!licenseUuid(invoice.gatewayAccountId)||
    invoice.provider!=="asaas"||invoice.environment!=="production"||invoice.invoiceStatus!=="paid"||invoice.paymentStatus!=="received"||
    invoice.subscriptionStatus!=="active"||invoice.competingInvoice!==false||invoice.periodEnd!==periodEnd||
    invoice.amountMinor!==terms.amountMinor||invoice.currency!==terms.currency||invoice.targetMappingId!==target.planBinding.mapping_id||
    !/^pay_[A-Za-z0-9_-]{1,128}$/.test(invoice.paymentId)||!/^cus_[A-Za-z0-9_-]{1,128}$/.test(invoice.providerCustomerRef))
    deny("migration_invoice_denied");
  if(!observation||observation.outcome!=="settled_verified"||!sameCommandLicenseScope(observation.scope,snapshot.scope)||
    observation.invoiceId!==invoice.invoiceId||observation.gatewayAccountId!==invoice.gatewayAccountId||
    observation.paymentId!==invoice.paymentId||observation.providerCustomerRef!==invoice.providerCustomerRef||
    observation.amountMinor!==invoice.amountMinor||observation.currency!==invoice.currency||!licenseUuid(observation.observationId)||
    !licenseIso(observation.observedAt)||observation.observedAt<periodStart||observation.observedAt>now.toISOString()||
    now.getTime()-Date.parse(observation.observedAt)>ATENDE_LICENSE_PROOF_TTL_MS)deny("migration_financial_evidence_denied");
  const request:CommandLicenseTransitionRequest={schema_version:COMMAND_LICENSE_TRANSITION_SCHEMA,product_code:"ATENDEVENDEIA",
    action:"MIGRATE_PLAN",command_id:ids.commandId,scope:snapshot.scope,license_id:snapshot.licenseId,revision:snapshot.revision+1,
    expected_revision:snapshot.revision,expected_projection_sha256:snapshot.projectionHash!,plan_binding:target.planBinding,
    period_start:periodStart,period_end:periodEnd,effective_at:periodStart,decision_id:ids.decisionId,policy_id:input.policyId,
    policy_version:input.policyVersion,approval_reference:input.approvalReference,consent_reference:input.consentReference,
    financial_reference:{kind:"settled_verified",invoice_id:invoice.invoiceId,observation_id:observation.observationId,observed_at:observation.observedAt}};
  return parseCommandLicenseTransitionBody(Buffer.from(commandLicenseCanonicalJson(request)));
}

export interface AtendeMigrationRetireInput {decisionId:string;licenseId:string;approvalReference:string}
export function parseAtendeMigrationRetire(value:unknown):AtendeMigrationRetireInput{
 if(!licenseExact(value,["decisionId","licenseId","approvalReference"])||!licenseUuid(value.decisionId)||!licenseUuid(value.licenseId)||!reference(value.approvalReference))
   deny("migration_retirement_invalid",400);
 return value as unknown as AtendeMigrationRetireInput;
}
export interface AtendeMigrationReplaceInput {priorDecisionId:string;input:AtendeMigrationInput}
export function parseAtendeMigrationReplace(value:unknown):AtendeMigrationReplaceInput{
 if(!licenseExact(value,["priorDecisionId","input"])||!licenseUuid(value.priorDecisionId))deny("migration_replacement_invalid",400);
 return {priorDecisionId:value.priorDecisionId,input:parseAtendeMigration(value.input)};
}
