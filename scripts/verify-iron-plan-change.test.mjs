import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyStartGrowth } from './verify-iron-plan-change.mjs';
import { verifyLegacySandboxStartGrowth } from '../tests/fixtures/iron-legacy-sandbox-evidence.mjs';

const gymId = 'gym-test', currency = 'BRL';
const day = n => '2026-12-' + String(n).padStart(2,'0') + 'T12:00:00Z';
const renewal = day(16), end = '2027-01-16T12:00:00Z';
function sample() {
  return {
    rule:317, gymId,
    source:{gymId,id:'s',plan:'START',amountMinor:14700,interval:'monthly',originalRenewalAt:renewal,renewalEnabled:false},
    target:{gymId,id:'g',plan:'GROWTH',amountMinor:29700,interval:'monthly',firstCycleStart:renewal,firstCycleEnd:end},
    authorization:{gymId,subscriptionId:'g',currency,amountMinor:29700,interval:'monthly',firstChargeAt:day(12),acceptedAt:day(12),providerReference:'auth'},
    invoice:{gymId,id:'inv',issuedAt:day(12),paidAt:day(13),currency,amountMinor:29700,kind:'upgrade_full',status:'paid',providerVerified:true,providerPaymentId:'full',fromSubscriptionId:'s',toSubscriptionId:'g'},
    cancellation:{gymId,sourceSubscriptionId:'s',status:'confirmed',providerVerified:true,confirmedAt:day(14),providerReference:'cancel'},
    license:{gymId,plan:'GROWTH',invoiceId:'inv',paymentId:'full',activatedAt:day(13)},
    ledger:{gymId,complete:true,from:day(12),through:end,payments:[
      {providerPaymentId:'full',invoiceId:'inv',subscriptionId:'g',kind:'upgrade_full',status:'paid',amountMinor:29700,currency,at:day(13)},
    ]},
  };
}
test('accepts only canonical full payment, preserved cycle and verified cancellation',()=>verifyStartGrowth(sample()));
for (const [name, mutate] of [
  ['legacy rule',e=>{delete e.rule}],
  ['downgrade',e=>{e.target.amountMinor=10000}],
  ['cross interval',e=>{e.target.interval='yearly'}],
  ['outside window',e=>{e.invoice.issuedAt=day(1)}],
  ['payment at renewal',e=>{e.invoice.paidAt=renewal}],
  ['differential',e=>{e.invoice.amountMinor=15000;e.invoice.kind='difference'}],
  ['wrong competence',e=>{e.target.firstCycleStart=day(13)}],
  ['unverified payment',e=>{e.invoice.providerVerified=false}],
  ['unverified cancellation',e=>{e.cancellation.providerVerified=false}],
  ['late cancellation',e=>{e.cancellation.confirmedAt=renewal}],
  ['duplicate source charge',e=>{e.ledger.payments.push({...e.ledger.payments[0],subscriptionId:'s'})}],
  ['duplicate target charge',e=>{e.ledger.payments.push({...e.ledger.payments[0],providerPaymentId:'second'})}],
  ['license prior to payment',e=>{e.license.activatedAt=day(12)}],
  ['incomplete ledger',e=>{e.ledger.complete=false}],
  ['wrong tenant',e=>{e.cancellation.gymId='other'}],
  ['source still enabled',e=>{e.source.renewalEnabled=true}],
]) test('rejects '+name,()=>{const e=sample();mutate(e);assert.throws(()=>verifyStartGrowth(e));});

test('legacy test-only verifier is not canonical authority',()=>{
  assert.throws(()=>verifyLegacySandboxStartGrowth(sample()));
});
