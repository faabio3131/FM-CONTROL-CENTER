import {deny} from "./atende-native-license";
import {parseAtendeSuspension,type AtendeSuspensionInput} from "./atende-native-suspension";
import {parseRestoration,type RestorationInput} from "./atende-native-restoration";
import {licenseExact,licenseIso,licenseUuid} from "@/domain/integration/atendevendeia-license-contract";

export const ATENDE_LIFECYCLE_JOB_MAX_ATTEMPTS=12;
export const ATENDE_LIFECYCLE_JOB_LEASE_MS=60_000;
export const ATENDE_LIFECYCLE_JOB_MAX_WINDOW_MS=90*86400000;
type DecisionJob={kind:"RENEW_PROOF"|"MIGRATION_PROOF";decisionId:string};
type SuspensionJob={kind:"SUSPEND";input:AtendeSuspensionInput};
type RestorationJob={kind:"RESTORATION";input:RestorationInput};
export type LifecycleJobOperation=DecisionJob|SuspensionJob|RestorationJob;
export interface LifecycleJobInput {operationId:string;licenseId:string;runAt:string;expiresAt:string;approvalReference:string;operation:LifecycleJobOperation;recoverExpired?:boolean}
const reference=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(v);
export function parseLifecycleJob(value:unknown):LifecycleJobInput{
 const keys=["operationId","licenseId","runAt","expiresAt","approvalReference","operation"];
 if(!(licenseExact(value,keys)||licenseExact(value,[...keys,"recoverExpired"]))||
 (value.recoverExpired!==undefined&&typeof value.recoverExpired!=="boolean")||
 !licenseUuid(value.operationId)||!licenseUuid(value.licenseId)||!licenseIso(value.runAt)||!licenseIso(value.expiresAt)||
 !reference(value.approvalReference)||value.runAt>=value.expiresAt||Date.parse(value.expiresAt)-Date.parse(value.runAt)>ATENDE_LIFECYCLE_JOB_MAX_WINDOW_MS)
 deny("lifecycle_job_invalid",400);
 const op=value.operation;
 let operation:LifecycleJobOperation;
 if(licenseExact(op,["kind","decisionId"])&&(op.kind==="RENEW_PROOF"||op.kind==="MIGRATION_PROOF")&&licenseUuid(op.decisionId)){
  operation={kind:op.kind,decisionId:op.decisionId};
 }else if(licenseExact(op,["kind","input"])&&op.kind==="SUSPEND"){
  const input=parseAtendeSuspension(op.input);if(input.licenseId!==value.licenseId)deny("lifecycle_job_scope_invalid",400);
  operation={kind:"SUSPEND",input};
 }else if(licenseExact(op,["kind","input"])&&op.kind==="RESTORATION"){
  const input=parseRestoration(op.input);if(input.licenseId!==value.licenseId)deny("lifecycle_job_scope_invalid",400);
  operation={kind:"RESTORATION",input};
 }else return deny("lifecycle_job_invalid",400);
 if(value.recoverExpired===true&&operation.kind==="RENEW_PROOF")deny("lifecycle_job_recovery_not_applicable",400);
 return {operationId:value.operationId,licenseId:value.licenseId,runAt:value.runAt,expiresAt:value.expiresAt,approvalReference:value.approvalReference,operation,
 ...(value.recoverExpired===undefined?{}:{recoverExpired:value.recoverExpired})};
}
export interface LifecycleJobCancel {jobId:string;approvalReference:string}
export function parseLifecycleJobCancel(value:unknown):LifecycleJobCancel{
 if(!licenseExact(value,["jobId","approvalReference"])||!licenseUuid(value.jobId)||!reference(value.approvalReference))deny("lifecycle_job_invalid",400);
 return {jobId:value.jobId,approvalReference:value.approvalReference};
}
export function lifecycleJobBackoff(attempts:number):number{
 return Math.min(6*3600000,15*60000*2**Math.min(Math.max(attempts-1,0),5));
}

/** Stable child identifiers: one replacement per authorized parent, not one per retry. */
export function lifecycleRecoveryUuid(hash:string):string{
 if(!/^[a-f0-9]{64}$/.test(hash))deny("lifecycle_job_integrity_invalid");
 return hash.slice(0,8)+"-"+hash.slice(8,12)+"-4"+hash.slice(13,16)+"-8"+hash.slice(17,20)+"-"+hash.slice(20,32);
}
