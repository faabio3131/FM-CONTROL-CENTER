import {describe,it,expect} from "vitest";
import {parseAtendeVendeiaQuota} from "@/infrastructure/integration/atendevendeia-read-parsers";
const asOf="2026-12-01T00:00:00.000Z";
const data=()=>({schema_version:"atendevendeia.fmcc.quota.v1",product_code:"ATENDEVENDEIA",as_of:asOf,period_key:"2026-12",authority:"LOCAL_TRANSACTIONAL_COUNTERS",tenants:[{tenantId:"tenant_a",active:true,metrics:[{metric:"aiActions",used:90,limit:100,remaining:10,thresholds:[70,90],blocked:false},{metric:"followUps",used:0,limit:1,remaining:1,thresholds:[],blocked:false},{metric:"recoveryActions",used:0,limit:0,remaining:0,thresholds:[100],blocked:true}]}]});
describe("C05 signed quota DTO",()=>{
 it("validates exact arithmetic and thresholds",()=>expect(parseAtendeVendeiaQuota(data(),asOf)).toEqual(data()));
 it("denies tampering and duplicated tenants",()=>{const a=data();a.tenants[0].metrics[0].remaining=20;expect(()=>parseAtendeVendeiaQuota(a,asOf)).toThrow();const b=data();b.tenants.push(b.tenants[0]);expect(()=>parseAtendeVendeiaQuota(b,asOf)).toThrow();});
 it("denies cost fields, fake zero and stale periods",()=>{const a=data();expect(()=>parseAtendeVendeiaQuota({...a,margin:10},asOf)).toThrow();expect(()=>parseAtendeVendeiaQuota({...a,period_key:"2026-11"},asOf)).toThrow();a.tenants[0].active=false;expect(()=>parseAtendeVendeiaQuota(a,asOf)).toThrow();});
});
