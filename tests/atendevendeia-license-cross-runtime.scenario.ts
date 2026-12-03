import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {spawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import pg from 'pg';
import {AtendeNativeLicenseService} from '@/application/billing/atende-native-license-service';
import {PostgresAtendeLicenseRepository} from '@/infrastructure/billing/postgres-atende-license-repository';
import {AsaasAtendePaymentReadOnlyClient} from '@/infrastructure/billing/asaas-atende-payment-readonly-client';
import {AtendeLicenseTransport,ATENDE_LICENSE_SENDER_SCHEMA} from '@/infrastructure/integration/atendevendeia-license-transport';
import {fmLocalCivilDate} from '@/domain/billing/vende-commercial-policy-v1';
import {ATENDE_LICENSE_SECRET_REF,ATENDE_LICENSE_SOURCE_TYPE,type AtendePrepareInput,type NativeLicenseSource} from '@/domain/billing/atende-native-license';
import {COMMAND_LICENSE_APPLY_SCHEMA,commandLicenseCanonicalJson,commandLicenseSha256,parseCommandLicenseApplyBody,
 type CommandLicenseApplyRequest} from '@/domain/integration/atendevendeia-license-contract';

const work=process.env.ATENDEVENDEIA_C04_WORKDIR,consumer=process.env.ATENDEVENDEIA_FIXTURE_ROOT;
if(!work||!consumer||resolve(work)!==work||realpathSync(work)!==work||(lstatSync(work).mode&0o777)!==0o700||
 process.env.NODE_ENV!=='test'||process.env.T10_FIRESTORE_EMULATOR!=='true'||process.env.FIRESTORE_EMULATOR_HOST!=='127.0.0.1:8089'||
 process.env.FIREBASE_PROJECT_ID!=='demo-atendevende-t10'||process.env.GOOGLE_APPLICATION_CREDENTIALS||
 process.env.NODE_EXTRA_CA_CERTS!==join(work,'ca.pem')||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw Error('Use the C04 cross-runtime harness');
const workdir:string=work,fixtureRoot:string=consumer;
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:10,allowExitOnIdle:true});
const repository=new PostgresAtendeLicenseRepository(pool);
const tenant='c04_command_'+randomUUID(),context={tenantId:tenant,userId:'synthetic-c04-owner',role:'owner' as const,correlationId:'c04-real-runtime'};
const registry=join(workdir,'command-bindings.json'),manifest=join(workdir,'fixture-manifest.json');
const env={...process.env,FM_COMMAND_PLATFORM_ORGANIZATION_ID:tenant,FMCC_ATENDEVENDEIA_LICENSE_ENABLED:'true',
 FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED:'true',FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED:'true',
 FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE:registry};
const originalCorporate=process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID;
const originalEnabled=process.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED,originalRegistry=process.env.FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE;
let productId:string,sourceId:string,gatewayId:string,mappingId:string,origin='',server:ChildProcess|undefined;
const payments=new Map<string,{invoiceId:string;customer:string;amount:number;status?:string;dueDate?:string;refunds?:unknown;chargeback?:unknown}>();
let paymentGets=0;
const paymentClient=new AsaasAtendePaymentReadOnlyClient(async()=> 'SYNTHETIC_C04_ASAAS_NEVER_PRODUCTION',
 (async(input,init)=>{
  const url=new URL(String(input));expect(url.protocol).toBe('https:');expect(init?.method??'GET').toBe('GET');
  const id=url.pathname.split('/').at(-1)!,row=payments.get(id);if(!row)throw Error('Unexpected synthetic payment');paymentGets++;
  return new Response(JSON.stringify({id,customer:row.customer,externalReference:row.invoiceId,value:row.amount/100,
   billingType:'PIX',deleted:false,status:row.status??'RECEIVED',...(row.dueDate?{dueDate:row.dueDate}:{}),
   ...(row.refunds===undefined?{}:{refunds:row.refunds}),...(row.chargeback===undefined?{}:{chargeback:row.chargeback})}),{status:200,headers:{'content-type':'application/json'}});
 }) as typeof fetch);
function proof(){return {userId:context.userId,verifiedAt:new Date()};}
function service(fetcher?:typeof fetch){return new AtendeNativeLicenseService(repository,paymentClient,new AtendeLicenseTransport({fetcher:fetcher??fetch}),()=>new Date(),env);}
function waitMessage(child:ChildProcess,type:string,id?:string):Promise<Record<string,unknown>>{
 return new Promise((done,reject)=>{
  const clean=()=>{clearTimeout(timer);child.off('message',receive);child.off('exit',exit);child.off('error',error);};
  const receive=(value:unknown)=>{if(!value||typeof value!=='object')return;const row=value as Record<string,unknown>;
   if(row.type===type&&(id===undefined||row.id===id)){clean();row.error?reject(Error(String(row.error))):done(row);}};
  const exit=()=>{clean();reject(Error('Synthetic HTTPS child exited'));},error=()=>{clean();reject(Error('Synthetic HTTPS child failed'));};
  const timer=setTimeout(()=>{clean();reject(Error('Synthetic IPC timeout'));},30000);
  child.on('message',receive);child.once('exit',exit);child.once('error',error);
 });
}
async function control(action:string,parameters:Record<string,unknown>={}):Promise<Record<string,unknown>>{
 if(!server?.connected)throw Error('Fixture unavailable');const id=randomUUID(),reply=waitMessage(server,'result',id);
 server.send({type:'control',id,action,...parameters});return (await reply).result as Record<string,unknown>;
}
async function startServer(){
 server=spawn(process.execPath,['--import','tsx',join(fixtureRoot,'tests/commandLicenseServer.fixture.ts')],{
  cwd:fixtureRoot,env:{...process.env,ATENDEVENDEIA_C04_PORT:origin?new URL(origin).port:'0'},stdio:['ignore','ignore','inherit','ipc'],
 });
 const ready=await waitMessage(server,'ready');if(typeof ready.origin!=='string'||!/^https:\/\/127\.0\.0\.1:\d+$/.test(ready.origin))throw Error('Invalid TLS fixture origin');
 if(origin)expect(ready.origin).toBe(origin);origin=ready.origin;
}
async function stopServer(){
 if(!server||server.exitCode!==null||server.signalCode!==null)return;
 const child=server,done=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
 if(child.connected)child.send({type:'shutdown'});else child.kill('SIGTERM');
 const timer=setTimeout(()=>child.kill('SIGKILL'),5000);await done;clearTimeout(timer);server=undefined;
}
interface Fixture{invoiceId:string;subscriptionId:string;customerId:string;localTenantId:string;paymentId:string;payer:string;start:string;end:string;legacy?:Record<string,unknown>}
async function newInvoice(base:Omit<Fixture,'invoiceId'|'paymentId'>):Promise<Fixture>{
 const invoiceId=(await pool.query(`INSERT INTO fmcc_billing_invoice(tenant_id,product_id,customer_id,subscription_id,gateway_account_id,amount_minor,status)
  VALUES($1,$2,$3,$4,$5,14990,'paid') RETURNING id`,[tenant,productId,base.customerId,base.subscriptionId,gatewayId])).rows[0].id as string;
 const paymentId='pay_'+randomUUID();await pool.query(`INSERT INTO fmcc_billing_provider_payment(tenant_id,invoice_id,gateway_account_id,external_payment_id,status)
  VALUES($1,$2,$3,$4,'received')`,[tenant,invoiceId,gatewayId,paymentId]);
 payments.set(paymentId,{invoiceId,customer:base.payer,amount:14990});return {...base,invoiceId,paymentId};
}
async function fixture(legacy=false,coverageDays=29):Promise<Fixture>{
 const payer='cus_'+randomUUID();
 const customerId=(await pool.query('INSERT INTO fmcc_billing_customer(tenant_id,external_customer_id) VALUES($1,$2) RETURNING id',[tenant,payer])).rows[0].id as string;
 const localTenantId='c04_local_'+randomUUID();await pool.query('INSERT INTO fmcc_billing_customer_binding(tenant_id,product_id,customer_id,external_tenant_id) VALUES($1,$2,$3,$4)',[tenant,productId,customerId,localTenantId]);
 const subscriptionId=(await pool.query("INSERT INTO fmcc_billing_subscription(tenant_id,product_id,customer_id,plan_code,status) VALUES($1,$2,$3,'PRO.C04_R1','active') RETURNING id",[tenant,productId,customerId])).rows[0].id as string;
 const start=new Date(Date.now()-86400000).toISOString(),end=new Date(Date.now()+coverageDays*86400000).toISOString();
 const subscription=legacy?{id:'legacy_'+randomUUID(),tenantId:localTenantId,planCode:'PRO',status:'ACTIVE',periodStart:start,
  periodEnd:new Date(Date.now()+10*86400000).toISOString(),createdAt:start,updatedAt:start}:undefined;
 await control('seed',{tenantId:localTenantId,...(subscription?{subscription}:{})});
 return newInvoice({customerId,localTenantId,subscriptionId,start,end,payer,legacy:subscription});
}
async function outbox(id:string){return (await pool.query('SELECT * FROM fmcc_atende_native_license_outbox WHERE tenant_id=$1 AND id=$2',[tenant,id])).rows[0];}
async function source():Promise<NativeLicenseSource>{return (await pool.query('SELECT * FROM fmcc_source_definition WHERE tenant_id=$1 AND id=$2',[tenant,sourceId])).rows[0];}
async function queued(f:Fixture,authorize=true,adopt=true,renew=false){
 const input:AtendePrepareInput={operationId:randomUUID(),invoiceId:f.invoiceId,sourceId,mappingId,periodStart:f.start,periodEnd:f.end,
  providerCustomerRef:f.payer,sourceRef:'contract:synthetic-C04',expectedProjectionSha256:f.legacy?commandLicenseSha256(commandLicenseCanonicalJson(f.legacy)):null,
  adoptionReference:f.legacy?{adoption_id:'adopt_'+randomUUID(),version:1}:null,...(renew?{lifecycleOperation:'RENEW' as const}:{})};
 const decision=await service().prepare(context,proof(),productId,input);
 const outcome=await service().verifyAndQueue(context,proof(),productId,decision.id);expect(outcome.state).toBe('pending');expect(outcome.commandId).not.toBeNull();
 const commandId=outcome.commandId!,row=await outbox(commandId),request=parseCommandLicenseApplyBody(Buffer.from(row.body));
 if(authorize)await control('authorize',{request});if(f.legacy&&adopt)await control('adopt',{request});
 return {commandId,decisionId:decision.id,body:row.body as string,request};
}
async function snapshot(f:Fixture){return control('inspect',{tenantId:f.localTenantId});}
async function buffered(response:Response){return new Response(await response.arrayBuffer(),{status:response.status,headers:response.headers});}

beforeAll(async()=>{
 const url=new URL(process.env.DATABASE_URL!);if(!['localhost','127.0.0.1'].includes(url.hostname)||url.pathname!=='/fmcc_c04_cross')throw Error('Isolated C04 Postgres required');
 process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID=tenant;process.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED='true';process.env.FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE=registry;
 productId=(await pool.query("INSERT INTO fmcc_product_definition(tenant_id,slug,name) VALUES($1,'atendevendeia','Synthetic C04 native Atende') RETURNING id",[tenant])).rows[0].id;
 gatewayId=(await pool.query("INSERT INTO fmcc_billing_gateway_account(tenant_id,provider,environment,label,secret_ref,status) VALUES($1,'asaas','production','Synthetic C04','vault://synthetic/c04','enabled') RETURNING id",[tenant])).rows[0].id;
 await pool.query("INSERT INTO fmcc_billing_product_route(tenant_id,product_id,gateway_account_id,status) VALUES($1,$2,$3,'enabled')",[tenant,productId,gatewayId]);
 sourceId=(await pool.query(`INSERT INTO fmcc_source_definition(tenant_id,product_id,name,source_type,authoritative_domain,sync_mode,secret_ref,config,mapping_version)
  VALUES($1,$2,'Synthetic native license',$3,'commercial-license','push',$4,$5,$6) RETURNING id`,[tenant,productId,ATENDE_LICENSE_SOURCE_TYPE,ATENDE_LICENSE_SECRET_REF,{baseUrl:'https://127.0.0.1:1'},COMMAND_LICENSE_APPLY_SCHEMA])).rows[0].id;
 await pool.query("INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,interval,amount_minor,currency,status) VALUES($1,$2,'PRO.C04_R1','Synthetic PRO frozen R1','monthly',14990,'BRL','active')",[tenant,productId]);
 mappingId=(await service().publishMapping(context,proof(),productId,{planCode:'PRO.C04_R1',localPlanCode:'PRO',sourceRef:'offer:synthetic-approved-C04'})).id;
 const binding={keyId:'c04_synthetic_issuer',generation:1,commandTenantId:tenant,commandProductId:productId,commandSourceId:sourceId,
  secretFile:join(workdir,'license.key'),enabled:true,expiresAt:new Date(Date.now()+90*86400000).toISOString()};
 writeFileSync(manifest,JSON.stringify({schema_version:'atendevendeia.command.license.cross-runtime.fixture.v1',bindings:[binding]}),{mode:0o600,flag:'wx'});
 await startServer();
 await pool.query('UPDATE fmcc_source_definition SET config=$3 WHERE tenant_id=$1 AND id=$2',[tenant,sourceId,{baseUrl:origin}]);
 writeFileSync(registry,JSON.stringify({schema_version:ATENDE_LICENSE_SENDER_SCHEMA,bindings:[{...binding,origin}]}),{mode:0o600,flag:'wx'});
});
afterAll(async()=>{
 await stopServer();
 try{
  for(const table of ['fmcc_audit_event','fmcc_atende_native_license_outbox','fmcc_atende_native_license_decision','fmcc_atende_native_lifecycle_policy','fmcc_atende_native_suspend_policy','fmcc_atende_native_suspend_due','fmcc_atende_native_migration_policy','fmcc_atende_native_restoration_policy','fmcc_atende_native_lifecycle_job','fmcc_atende_native_license_binding','fmcc_atende_native_license_mapping',
   'fmcc_billing_audit_event','fmcc_billing_provider_payment','fmcc_billing_invoice','fmcc_billing_subscription','fmcc_billing_customer_binding',
   'fmcc_billing_customer','fmcc_billing_product_plan','fmcc_billing_product_route','fmcc_billing_gateway_account','fmcc_source_definition','fmcc_product_definition'])
   await pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`,[tenant]);
 }finally{
  for(const [name,value] of Object.entries({FM_COMMAND_PLATFORM_ORGANIZATION_ID:originalCorporate,FMCC_ATENDEVENDEIA_LICENSE_ENABLED:originalEnabled,FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE:originalRegistry})){
   if(value===undefined)delete process.env[name];else process.env[name]=value;
  }await pool.end();
 }
});

describe('C04 actual Command sender ↔ Atende HTTPS + PostgreSQL + Firestore',()=>{
 it('delivers paid licenses independently to two existing SaaS tenants',async()=>{
  const a=await fixture(),b=await fixture(),qa=await queued(a),qb=await queued(b);
  const results=await Promise.all([service().dispatch(context,proof(),productId,qa.commandId),service().dispatch(context,proof(),productId,qb.commandId)]);
  expect(results.map(r=>r.state)).toEqual(['delivered','delivered']);
  for(const [f,q] of [[a,qa],[b,qb]] as const){const s=await snapshot(f);
   expect(s.subscription).toMatchObject({tenantId:f.localTenantId,planCode:'PRO',status:'ACTIVE',source:'COMMAND_C04',periodStart:f.start,periodEnd:f.end});
   expect(s.state).toMatchObject({revision:1,licenseId:q.request.license_id});expect(s.receipts).toHaveLength(1);
   expect((await outbox(q.commandId)).receipt.body_sha256).toBe(commandLicenseSha256(q.body));
  }expect(qa.request.license_id).not.toBe(qb.request.license_id);expect(paymentGets).toBeGreaterThanOrEqual(2);
 });
 it('concurrent deliveries with fresh nonces create exactly one projection and one receipt',async()=>{
  const f=await fixture(),q=await queued(f),s=await source();
  const result=await Promise.all([new AtendeLicenseTransport({fetcher:fetch}).exchange('apply',s,q.body,async()=>{}),new AtendeLicenseTransport({fetcher:fetch}).exchange('apply',s,q.body,async()=>{})]);
  expect(result.map(r=>r.outcome).sort()).toEqual(['ALREADY_APPLIED','APPLIED']);
  const before=await snapshot(f);expect(before.receipts).toHaveLength(1);
  expect(await service().dispatch(context,proof(),productId,q.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  expect((await snapshot(f)).subscription).toEqual(before.subscription);
 });
 it('survives a lost ACK and receiver restart by reading the exact durable receipt',async()=>{
  const f=await fixture(),q=await queued(f);
  const loseAck:typeof fetch=async(input,init)=>{await (await fetch(input,init)).arrayBuffer();throw Error('Synthetic ACK lost after commit');};
  expect((await service(loseAck).dispatch(context,proof(),productId,q.commandId)).state).toBe('unknown');
  const before=await snapshot(f);expect(before.receipts).toHaveLength(1);
  await stopServer();await startServer();
  expect(await service().reconcile(context,proof(),productId,q.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  expect((await snapshot(f)).subscription).toEqual(before.subscription);expect((await outbox(q.commandId)).body).toBe(q.body);
 });
 it('recovers a pre-commit fault only with a new settlement proof and the same command after backoff',async()=>{
  const f=await fixture(),q=await queued(f);await control('fail_before_commit');
  expect((await service().dispatch(context,proof(),productId,q.commandId)).state).toBe('unknown');
  expect(await snapshot(f)).toMatchObject({subscription:null,state:null,receipts:[]});
  expect((await service().reconcile(context,proof(),productId,q.commandId)).state).toBe('unknown');
  expect((await outbox(q.commandId)).last_error).toBe('receipt_not_found');
  await expect(service().dispatch(context,proof(),productId,q.commandId)).rejects.toThrow('receipt_reconciliation_required');
  expect((await pool.query('SELECT count(*)::int n FROM fmcc_atende_native_license_outbox WHERE invoice_id=$1',[f.invoiceId])).rows[0].n).toBe(1);
  await expect(service().retryExact(context,proof(),productId,q.commandId)).rejects.toThrow();
  // Advance only the Command scheduling clock; HTTPS authentication and both
  // persistence engines remain real. No sleep or production timestamp changes.
  const retryTime=new Date(Date.now()+31000),retryProof={userId:context.userId,verifiedAt:retryTime};
  const retryService=new AtendeNativeLicenseService(repository,paymentClient,new AtendeLicenseTransport({fetcher:fetch}),()=>retryTime,env);
  await expect(retryService.retryExact(context,retryProof,productId,q.commandId)).rejects.toThrow('retry_exact_not_authorized');
  await retryService.verifyAndQueue(context,retryProof,productId,q.decisionId);
  expect(await retryService.retryExact(context,retryProof,productId,q.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  expect((await outbox(q.commandId)).body).toBe(q.body);expect((await outbox(q.commandId)).apply_attempts).toBe(2);
  expect((await snapshot(f)).receipts).toHaveLength(1);
 });
 it('denies cross-customer/tenant authority, changed business bytes and replayed nonces',async()=>{
  const a=await fixture(),b=await fixture(),qa=await queued(a),qb=await queued(b),s=await source();
  const foreign:CommandLicenseApplyRequest={...qa.request,command_id:randomUUID(),scope:{...qa.request.scope,local_tenant_id:b.localTenantId}};
  await expect(new AtendeLicenseTransport({fetcher:fetch}).exchange('apply',s,commandLicenseCanonicalJson(foreign),async()=>{})).rejects.toThrow('remote_outcome_unknown');
  expect((await snapshot(b)).subscription).toBeNull();
  let captured:{url:string;init:RequestInit}|undefined;
  const capture:typeof fetch=async(input,init)=>{captured={url:String(input),init:{...init,headers:new Headers(init?.headers),signal:undefined}};return fetch(input,init);};
  expect((await service(capture).dispatch(context,proof(),productId,qa.commandId)).state).toBe('delivered');
  expect((await fetch(captured!.url,captured!.init)).status).toBe(409);
  const altered=commandLicenseCanonicalJson({...qa.request,period_end:new Date(Date.parse(qa.request.period_end)+86400000).toISOString()});
  await expect(new AtendeLicenseTransport({fetcher:fetch}).exchange('apply',s,altered,async()=>{})).rejects.toThrow('remote_outcome_unknown');
  expect((await snapshot(a)).receipts).toHaveLength(1);expect((await outbox(qb.commandId)).state).toBe('pending');
 });
 it('rejects a tampered signed response and reconciles actual application without replay',async()=>{
  const f=await fixture(),q=await queued(f);
  const tamper:typeof fetch=async(input,init)=>{const response=await fetch(input,init),bytes=Buffer.from(await response.arrayBuffer());bytes[bytes.length-2]^=1;
   return new Response(bytes,{status:response.status,headers:response.headers});};
  expect((await service(tamper).dispatch(context,proof(),productId,q.commandId)).state).toBe('unknown');
  expect((await service().reconcile(context,proof(),productId,q.commandId)).state).toBe('delivered');
  expect((await snapshot(f)).receipts).toHaveLength(1);
 });
 it('adopts only the explicit approved legacy snapshot and preserves local identity/history',async()=>{
  const denied=await fixture(true),bad=await queued(denied,true,false);
  expect((await service().dispatch(context,proof(),productId,bad.commandId)).state).toBe('unknown');
  expect((await snapshot(denied)).subscription).toEqual(denied.legacy);
  const f=await fixture(true),q=await queued(f);
  expect((await service().dispatch(context,proof(),productId,q.commandId)).state).toBe('delivered');
  const state=await snapshot(f);expect(state.subscription).toMatchObject({id:f.legacy!.id,createdAt:f.legacy!.createdAt,source:'COMMAND_C04'});
  expect(state.adoptions).toMatchObject([{state:'CONSUMED',consumedByCommandId:q.commandId,version:2}]);
  expect((await service().reconcile(context,proof(),productId,q.commandId)).state).toBe('delivered');expect((await snapshot(f)).receipts).toHaveLength(1);
 });
 it('extends the same active license and recognizes the earlier receipt without rolling back revision two',async()=>{
  const f=await fixture(),first=await queued(f);await service().dispatch(context,proof(),productId,first.commandId);
  const next=await newInvoice({...f,legacy:undefined,start:f.end,end:new Date(Date.parse(f.end)+30*86400000).toISOString()});
  const second=await queued(next,false);expect(second.request.revision).toBe(2);expect(second.request.period_start).toBe(f.start);
  expect((await service().dispatch(context,proof(),productId,second.commandId)).state).toBe('delivered');
  const before=await snapshot(f);expect(before.state).toMatchObject({revision:2});expect(before.receipts).toHaveLength(2);
  expect(await service().reconcile(context,proof(),productId,first.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  expect((await snapshot(f)).subscription).toEqual(before.subscription);
 });
 it('C06 explicit renewal uses the same signed receipt and revision across PostgreSQL and Firestore',async()=>{
  const f=await fixture(),first=await queued(f);await service().dispatch(context,proof(),productId,first.commandId);
  const next=await newInvoice({...f,start:f.end,end:new Date(Date.parse(f.end)+30*86400000).toISOString()});
  await pool.query("UPDATE fmcc_billing_invoice SET period_end=$3 WHERE tenant_id=$1 AND id=$2",[tenant,next.invoiceId,next.end]);
  const q=await queued(next,false,false,true);
  expect(q.request).toMatchObject({schema_version:'atendevendeia.command.license.renew.v1',revision:2,expected_revision:1});
  expect(await service().dispatch(context,proof(),productId,q.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  const applied=await snapshot(f);expect(applied.subscription).toMatchObject({periodEnd:next.end,status:'ACTIVE'});expect(applied.receipts).toHaveLength(2);
  expect(await service().reconcile(context,proof(),productId,q.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  expect((await snapshot(f)).subscription).toEqual(applied.subscription);
 });

 it('C06 worker refreshes expired renewal proof and delivers the original command over HTTPS and Firestore',async()=>{
  const f=await fixture(),first=await queued(f);await service().dispatch(context,proof(),productId,first.commandId);
  const next=await newInvoice({...f,start:f.end,end:new Date(Date.parse(f.end)+30*86400000).toISOString()});
  await pool.query("UPDATE fmcc_billing_invoice SET period_end=$3 WHERE tenant_id=$1 AND id=$2",[tenant,next.invoiceId,next.end]);
  let current=new Date(),applies=0;
  const licenseId=first.request.license_id,auth=()=>({userId:context.userId,verifiedAt:current});
  const svc=new AtendeNativeLicenseService(repository,paymentClient,new AtendeLicenseTransport({fetcher:async(input,init)=>{
    const body=JSON.parse(String(init?.body));if(body.license_id===licenseId&&String(input).endsWith('/apply'))applies++;
    return fetch(input,init);
  }}),()=>current,{...env,FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED:'true',
    FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED:'true',FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED:'true'});
  const d=await svc.prepare(context,auth(),productId,{operationId:randomUUID(),invoiceId:next.invoiceId,sourceId,mappingId,
    periodStart:next.start,periodEnd:next.end,providerCustomerRef:next.payer,sourceRef:'contract:synthetic-C04',
    expectedProjectionSha256:null,adoptionReference:null,lifecycleOperation:'RENEW'});
  const intent={operationId:randomUUID(),licenseId,runAt:current.toISOString(),expiresAt:new Date(current.getTime()+86400000).toISOString(),
    approvalReference:'fixture:renewal-recovery',recoverExpired:true,operation:{kind:'RENEW_PROOF',decisionId:d.id}};
  await svc.scheduleLifecycleJob(context,auth(),productId,intent);
  const job=await repository.claimLifecycleJob(context,current);expect(job?.id).toBe(intent.operationId);
  const q=await svc.verifyAndQueue(context,auth(),productId,d.id);expect(q.state).toBe('pending');
  await repository.finishLifecycleJob(context,job!,current,null);
  const commandId=q.commandId!,frozen=await outbox(commandId);
  current=new Date(current.getTime()+300001);
  try{
    await control('set_domain_clock',{now:current.getTime()});
    const run=await svc.runWorker();
    expect(run.recovery).toEqual(expect.arrayContaining([expect.objectContaining({jobId:intent.operationId,state:'pending'})]));
    expect(applies).toBe(0);expect((await snapshot(f)).receipts).toHaveLength(1);
    expect(await outbox(commandId)).toMatchObject({id:frozen.id,body:frozen.body,body_sha256:frozen.body_sha256,invoice_id:next.invoiceId,attempts:0});
    await svc.runWorker();
    expect(applies).toBe(1);expect((await outbox(commandId)).state).toBe('delivered');
    const remote=await snapshot(f);expect(remote.subscription).toMatchObject({periodEnd:next.end,status:'ACTIVE'});expect(remote.receipts).toHaveLength(2);
    await svc.runWorker();expect(applies).toBe(1);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_invoice WHERE subscription_id=$1",[f.subscriptionId])).rows[0].n).toBe(2);
  }finally{await control('set_domain_clock',{now:null});}
 });
 it.each(['receipt','fence'] as const)('C06 native suspension preserves committed receipt via %s after lost ACK',async mode=>{
  const f=await fixture(false,1),initial=await queued(f);
  expect(await service().dispatch(context,proof(),productId,initial.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  const licenseId=initial.request.license_id,policyId='c06_native_suspend';
  const unpaid=await newInvoice(f),dueDate=fmLocalCivilDate(new Date(f.end));
  const periodEnd=new Date(Date.parse(f.end)+30*86400000).toISOString();
  await pool.query("UPDATE fmcc_billing_invoice SET status='pending',period_end=$3 WHERE tenant_id=$1 AND id=$2",[tenant,unpaid.invoiceId,periodEnd]);
  await pool.query("UPDATE fmcc_billing_provider_payment SET status='pending' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,unpaid.invoiceId]);
  payments.set(unpaid.paymentId,{invoiceId:unpaid.invoiceId,customer:unpaid.payer,amount:14990,status:'OVERDUE',dueDate});
  let current=new Date(),loseResponse=true,applyCalls=0;
  const auth=()=>({userId:context.userId,verifiedAt:current});
  const suspensionEnv={...env,FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED:'true'};
  const transport=new AtendeLicenseTransport({fetcher:async(input,init)=>{
   const response=await buffered(await fetch(input,init));
   if(loseResponse){loseResponse=false;applyCalls++;throw Error('synthetic suspension response lost');}
   return response;
  }});
  const svc=new AtendeNativeLicenseService(repository,paymentClient,transport,()=>current,suspensionEnv);
  const policy=await svc.publishSuspendPolicy(context,auth(),productId,{licenseId,policyId,expectedVersion:0,enabled:true,approvalReference:'fixture:suspend-policy',
   calendar:{authority:'fm_governed_business_calendar',revision:'fixture-suspend-calendar',timezone:'America/Sao_Paulo',
    validFrom:dueDate,validThrough:fmLocalCivilDate(new Date(Date.parse(f.end)+30*86400000)),holidays:[]}});
  await control('authorize_suspension',{tenantId:f.localTenantId,policyId,policyVersion:policy.version});
  await svc.publishSuspendDue(context,auth(),productId,{licenseId,invoiceId:unpaid.invoiceId,expectedVersion:0,dueDate,approvalReference:'fixture:invoice-due'});
  const input={licenseId,invoiceId:unpaid.invoiceId,operationId:randomUUID(),expectedRevision:1,policyId,policyVersion:policy.version,approvalReference:'fixture:suspend'};
  await expect(svc.requestSuspension(context,auth(),productId,input)).rejects.toThrow('suspension_not_due');
  current=new Date(Date.parse(f.end)+10*86400000);
  try{
   await control('set_domain_clock',{now:current.getTime()});
   const q=await svc.requestSuspension(context,auth(),productId,input);
   expect(q.state).toBe('pending');expect(q.commandId).not.toBeNull();const commandId=q.commandId!;
   const body=JSON.parse((await outbox(commandId)).body);
   expect(body).toMatchObject({action:'SUSPEND',revision:2,financial_reference:{kind:'unpaid_verified',invoice_id:unpaid.invoiceId}});
   expect((await snapshot(f)).subscription).toMatchObject({status:'ACTIVE'});
   expect(await svc.dispatch(context,auth(),productId,commandId)).toMatchObject({state:'unknown'});
   expect(applyCalls).toBe(1);
   const remote=await snapshot(f);expect(remote.subscription).toMatchObject({status:'PAST_DUE',periodEnd:f.end});
   expect(remote.state).toMatchObject({revision:2});expect(remote.receipts).toHaveLength(2);
   current=new Date(current.getTime()+10*60_000);
   await control('set_domain_clock',{now:current.getTime()});
   expect(await (mode==='fence'?svc.fenceSuspension(context,auth(),productId,commandId):svc.reconcile(context,auth(),productId,commandId))).toMatchObject({state:'delivered',reviewRequired:null});
   expect((await outbox(commandId)).fence).toBeNull();
   expect((await outbox(commandId)).receipt).toMatchObject({revision:2,projection_sha256:(remote.state as {projectionSha256:string}).projectionSha256});
   expect((await pool.query("SELECT status FROM fmcc_billing_subscription WHERE tenant_id=$1 AND id=$2",[tenant,f.subscriptionId])).rows[0].status).toBe('past_due');
   expect((await snapshot(f)).receipts).toHaveLength(2);expect(applyCalls).toBe(1);
   await expect(svc.retryExact(context,auth(),productId,commandId)).rejects.toThrow('suspension_reconciliation_required');
  }finally{await control('set_domain_clock',{now:null});}
 });
 it('C06 fences a lost unsent suspension over signed HTTPS, recovers lost fence ACK and safely replaces it',async()=>{
  const f=await fixture(false,1),initial=await queued(f);
  expect(await service().dispatch(context,proof(),productId,initial.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  const licenseId=initial.request.license_id,policyId='c06_native_suspend';
  const unpaid=await newInvoice(f),dueDate=fmLocalCivilDate(new Date(f.end));
  const periodEnd=new Date(Date.parse(f.end)+30*86400000).toISOString();
  await pool.query("UPDATE fmcc_billing_invoice SET status='pending',period_end=$3 WHERE tenant_id=$1 AND id=$2",[tenant,unpaid.invoiceId,periodEnd]);
  await pool.query("UPDATE fmcc_billing_provider_payment SET status='pending' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,unpaid.invoiceId]);
  payments.set(unpaid.paymentId,{invoiceId:unpaid.invoiceId,customer:unpaid.payer,amount:14990,status:'OVERDUE',dueDate});
  let current=new Date(),loseApply=true,loseFence=true;
  const auth=()=>({userId:context.userId,verifiedAt:current});
  const suspensionEnv={...env,FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED:'true'};
  const transport=new AtendeLicenseTransport({fetcher:async(input,init)=>{
   if(String(input).endsWith('/apply')&&loseApply){loseApply=false;throw Error('synthetic lost apply before remote arrival');}
   const response=await buffered(await fetch(input,init));
   if(String(input).endsWith('/fence')&&loseFence){loseFence=false;throw Error('synthetic fence ACK lost');}
   return response;
  }});
  const svc=new AtendeNativeLicenseService(repository,paymentClient,transport,()=>current,suspensionEnv);
  const policy=await svc.publishSuspendPolicy(context,auth(),productId,{licenseId,policyId,expectedVersion:0,enabled:true,approvalReference:'fixture:suspend-policy',
   calendar:{authority:'fm_governed_business_calendar',revision:'fixture-suspend-calendar',timezone:'America/Sao_Paulo',
    validFrom:dueDate,validThrough:fmLocalCivilDate(new Date(Date.parse(f.end)+30*86400000)),holidays:[]}});
  await control('authorize_suspension',{tenantId:f.localTenantId,policyId,policyVersion:policy.version});
  await svc.publishSuspendDue(context,auth(),productId,{licenseId,invoiceId:unpaid.invoiceId,expectedVersion:0,dueDate,approvalReference:'fixture:invoice-due'});
  const input={licenseId,invoiceId:unpaid.invoiceId,operationId:randomUUID(),expectedRevision:1,policyId,policyVersion:policy.version,approvalReference:'fixture:suspend'};
  await expect(svc.requestSuspension(context,auth(),productId,input)).rejects.toThrow('suspension_not_due');
  current=new Date(Date.parse(f.end)+10*86400000);
  try{
   await control('set_domain_clock',{now:current.getTime()});
   const q=await svc.requestSuspension(context,auth(),productId,input);
   expect(q.state).toBe('pending');expect(q.commandId).not.toBeNull();const commandId=q.commandId!;
   const body=JSON.parse((await outbox(commandId)).body);
   expect(body).toMatchObject({action:'SUSPEND',revision:2,financial_reference:{kind:'unpaid_verified',invoice_id:unpaid.invoiceId}});
   expect((await snapshot(f)).subscription).toMatchObject({status:'ACTIVE'});
   expect(await svc.dispatch(context,auth(),productId,commandId)).toMatchObject({state:'unknown'});
   expect((await snapshot(f)).state).toMatchObject({revision:1});
   await expect(svc.fenceSuspension(context,auth(),productId,commandId)).rejects.toThrow('suspension_fence_not_due');
   current=new Date(current.getTime()+10*60_000);
   await control('set_domain_clock',{now:current.getTime()});
   expect(await svc.reconcile(context,auth(),productId,commandId)).toMatchObject({state:'unknown'});
   expect((await outbox(commandId)).last_not_found_at).not.toBeNull();
   expect(await svc.fenceSuspension(context,auth(),productId,commandId)).toMatchObject({state:'unknown'});
   const fencedRemote=await snapshot(f);expect(fencedRemote.state).toMatchObject({revision:1});
   expect(fencedRemote.receipts).toHaveLength(2);
   expect((fencedRemote.receipts as Record<string,unknown>[]).find(r=>r.command_id===commandId)).toMatchObject({schema_version:'atendevendeia.command.license.fence-record.v1',body_sha256:commandLicenseSha256((await outbox(commandId)).body)});
   await expect(svc.requestSuspension(context,auth(),productId,{...input,operationId:randomUUID()})).rejects.toThrow('prior_command_unresolved');
   const raw=(await outbox(commandId)).body as string,s=await source(),direct=new AtendeLicenseTransport({fetcher:fetch});
   await expect(direct.exchange('apply',s,raw,async()=>{})).rejects.toThrow('remote_outcome_unknown');
   current=new Date(current.getTime()+10*60_000);await control('set_domain_clock',{now:current.getTime()});
   expect(await svc.fenceSuspension(context,auth(),productId,commandId)).toMatchObject({state:'superseded',reviewRequired:null});
   const local=await outbox(commandId);expect(local.fence).toMatchObject({command_id:commandId,body_sha256:local.body_sha256,expected_revision:1});
   expect(local.receipt).toBeNull();expect(local.fence_attempts).toBe(2);
   expect((await pool.query("SELECT status FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].status).toBe('active');
   await expect(pool.query("UPDATE fmcc_atende_native_license_outbox SET fence=NULL WHERE id=$1",[commandId])).rejects.toThrow(/immutable/);
   const replacement=await svc.requestSuspension(context,auth(),productId,{...input,operationId:randomUUID()});
   expect(replacement.commandId).not.toBe(commandId);
   expect(await svc.dispatch(context,auth(),productId,replacement.commandId!)).toMatchObject({state:'delivered',reviewRequired:null});
   expect((await snapshot(f)).state).toMatchObject({revision:2});
   expect((await snapshot(f)).receipts).toHaveLength(3);
   await expect(direct.exchange('apply',s,raw,async()=>{})).rejects.toThrow('remote_outcome_unknown');
  }finally{await control('set_domain_clock',{now:null});}
 });
 it('C06 MIGRATE_PLAN freezes destination, fences lost delivery, reuses invoice and reconciles committed late receipt',async()=>{
  const f=await fixture(false,1),initial=await queued(f);
  expect(await service().dispatch(context,proof(),productId,initial.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  const licenseId=initial.request.license_id,policyId='c06_migrate_next_cycle';
  await pool.query("INSERT INTO fmcc_billing_product_plan(tenant_id,product_id,plan_code,name,interval,amount_minor,currency,status) VALUES($1,$2,'PREMIUM.MIGRATION','Premium fixture','monthly',29990,'BRL','active')",[tenant,productId]);
  const target=await service().publishMapping(context,proof(),productId,{planCode:'PREMIUM.MIGRATION',localPlanCode:'PREMIUM',sourceRef:'fixture:migration-offer'});
  let current=new Date(),loseApply=true,loseCommitted=false,loseFence=true;
  const auth=()=>({userId:context.userId,verifiedAt:current});
  const migrationEnv={...env,FMCC_ATENDEVENDEIA_MIGRATION_ENABLED:'true'};
  const transport=new AtendeLicenseTransport({fetcher:async(input,init)=>{
    if(String(input).endsWith('/apply')&&loseApply){loseApply=false;throw Error('synthetic migration apply never reached receiver');}
    const response=await buffered(await fetch(input,init));
    if(String(input).endsWith('/fence')&&loseFence){loseFence=false;throw Error('synthetic fence ACK lost');}
    if(String(input).endsWith('/apply')&&loseCommitted){loseCommitted=false;throw Error('synthetic committed migration ACK lost');}
    return response;
  }});
  const svc=new AtendeNativeLicenseService(repository,paymentClient,transport,()=>current,migrationEnv);
  const policy=await svc.publishMigrationPolicy(context,auth(),productId,{licenseId,policyId,expectedVersion:0,enabled:true,targetMappingId:target.id,approvalReference:'fixture:migration-policy'});
  const input={operationId:randomUUID(),licenseId,expectedRevision:1,targetMappingId:target.id,periodEnd:new Date(Date.parse(f.end)+30*86400000).toISOString(),
    policyId,policyVersion:policy.version,approvalReference:'fixture:migration',consentReference:'fixture:consent'};
  const a=await svc.prepareMigration(context,auth(),productId,input);
  expect(await svc.prepareMigration(context,auth(),productId,input)).toEqual(a);
  expect(a.terms).toMatchObject({periodStart:f.end,amountMinor:29990});
  await control('authorize_migration',{tenantId:f.localTenantId,policyId,policyVersion:policy.version,targetPlanBinding:a.terms.target.planBinding});
  expect((await snapshot(f)).subscription).toMatchObject({planCode:'PRO',status:'ACTIVE'});
  await expect(svc.verifyMigration(context,auth(),productId,a.decisionId)).rejects.toThrow('migration_not_due');
  await pool.query("UPDATE fmcc_billing_invoice SET status='paid' WHERE tenant_id=$1 AND id=$2",[tenant,a.invoiceId]);
  const paymentId='pay_'+randomUUID();
  await pool.query("INSERT INTO fmcc_billing_provider_payment(tenant_id,invoice_id,gateway_account_id,external_payment_id,status) VALUES($1,$2,$3,$4,'received')",[tenant,a.invoiceId,gatewayId,paymentId]);
  payments.set(paymentId,{invoiceId:a.invoiceId,customer:f.payer,amount:29990});
  current=new Date(f.end);
  try{
   await control('set_domain_clock',{now:current.getTime()});
   const q=await svc.verifyMigration(context,auth(),productId,a.decisionId);expect(q.state).toBe('pending');expect(q.commandId).not.toBeNull();
   expect(await svc.dispatch(context,auth(),productId,q.commandId!)).toMatchObject({state:'unknown'});
   expect((await snapshot(f)).subscription).toMatchObject({planCode:'PRO'});
   await expect(svc.retryExact(context,auth(),productId,q.commandId!)).rejects.toThrow('migration_reconciliation_required');
   current=new Date(current.getTime()+10*60_000);await control('set_domain_clock',{now:current.getTime()});
   expect(await svc.fenceMigration(context,auth(),productId,q.commandId!)).toMatchObject({state:'unknown'});
   await expect(svc.replaceMigration(context,auth(),productId,{priorDecisionId:a.decisionId,input:{...input,operationId:randomUUID()}})).rejects.toThrow('migration_replacement_denied');
   current=new Date(current.getTime()+10*60_000);await control('set_domain_clock',{now:current.getTime()});
   expect(await svc.fenceMigration(context,auth(),productId,q.commandId!)).toMatchObject({state:'superseded'});
   const old=await outbox(q.commandId!);expect(old.fence).toMatchObject({command_id:q.commandId,body_sha256:old.body_sha256});
   const replacement=await svc.replaceMigration(context,auth(),productId,{priorDecisionId:a.decisionId,input:{...input,operationId:randomUUID()}});
   expect(replacement.invoiceId).toBe(a.invoiceId);
   expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_invoice WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0].n).toBe(2);
   const fresh=await svc.verifyMigration(context,auth(),productId,replacement.decisionId);
   expect(fresh.commandId).not.toBe(q.commandId);
   loseCommitted=true;expect(await svc.dispatch(context,auth(),productId,fresh.commandId!)).toMatchObject({state:'unknown'});
   expect((await snapshot(f)).subscription).toMatchObject({planCode:'PREMIUM',status:'ACTIVE',periodStart:f.end,periodEnd:input.periodEnd});
   expect((await pool.query("SELECT plan_code FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].plan_code).toBe('PRO.C04_R1');
   current=new Date(current.getTime()+10*60_000);await control('set_domain_clock',{now:current.getTime()});
   expect(await svc.fenceMigration(context,auth(),productId,fresh.commandId!)).toMatchObject({state:'delivered',reviewRequired:null});
   expect((await outbox(fresh.commandId!)).fence).toBeNull();
   expect((await pool.query("SELECT plan_code FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].plan_code).toBe('PREMIUM.MIGRATION');
   expect((await pool.query("SELECT mapping_id,last_revision FROM fmcc_atende_native_license_binding WHERE id=$1",[licenseId])).rows[0]).toEqual({mapping_id:target.id,last_revision:2});
   const historic=(await outbox(initial.commandId)).receipt;
   expect(await svc.reconcile(context,auth(),productId,initial.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
   expect((await outbox(initial.commandId)).receipt).toEqual(historic);
   expect((await snapshot(f)).receipts).toHaveLength(3);
  }finally{await control('set_domain_clock',{now:null});}
 });
 it('C06 REACTIVATE and REFUND_REVOKE use the same paid invoice, durable fencing and late receipt without charging again',async()=>{
  const f=await fixture(false,1),initial=await queued(f);
  expect(await service().dispatch(context,proof(),productId,initial.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
  const licenseId=initial.request.license_id,policyId='c06_restore_suspend',next=await newInvoice(f),dueDate=fmLocalCivilDate(new Date(f.end));
  const periodEnd=new Date(Date.parse(f.end)+30*86400000).toISOString();
  await pool.query("UPDATE fmcc_billing_invoice SET status='pending',period_end=$3 WHERE tenant_id=$1 AND id=$2",[tenant,next.invoiceId,periodEnd]);
  await pool.query("UPDATE fmcc_billing_provider_payment SET status='pending' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,next.invoiceId]);
  payments.set(next.paymentId,{invoiceId:next.invoiceId,customer:next.payer,amount:14990,status:'OVERDUE',dueDate});
  let current=new Date(),loseApply=false,loseFence=false,loseReceipt=false,applies=0;
  const auth=()=>({userId:context.userId,verifiedAt:current});
  const lifecycleEnv={...env,FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED:'true',FMCC_ATENDEVENDEIA_RESTORATION_ENABLED:'true'};
  const transport=new AtendeLicenseTransport({fetcher:async(input,init)=>{
    const apply=String(input).endsWith('/apply'),fence=String(input).endsWith('/fence');
    if(apply)applies++;
    if(apply&&loseApply){loseApply=false;throw Error('synthetic request lost before receiver');}
    const response=await buffered(await fetch(input,init));
    if(fence&&loseFence){loseFence=false;throw Error('synthetic fence response lost');}
    if(apply&&loseReceipt){loseReceipt=false;throw Error('synthetic applied receipt lost');}
    return response;
  }});
  const svc=new AtendeNativeLicenseService(repository,paymentClient,transport,()=>current,lifecycleEnv);
  const policy=await svc.publishSuspendPolicy(context,auth(),productId,{licenseId,policyId,expectedVersion:0,enabled:true,approvalReference:'fixture:suspend-policy',
    calendar:{authority:'fm_governed_business_calendar',revision:'fixture-restore-calendar',timezone:'America/Sao_Paulo',
      validFrom:dueDate,validThrough:fmLocalCivilDate(new Date(periodEnd)),holidays:[]}});
  await svc.publishSuspendDue(context,auth(),productId,{licenseId,invoiceId:next.invoiceId,expectedVersion:0,dueDate,approvalReference:'fixture:due'});
  await control('authorize_suspension',{tenantId:f.localTenantId,policyId,policyVersion:policy.version});
  current=new Date(Date.parse(f.end)+10*86400000);
  try{
    await control('set_domain_clock',{now:current.getTime()});
    const suspend=await svc.requestSuspension(context,auth(),productId,{licenseId,invoiceId:next.invoiceId,operationId:randomUUID(),expectedRevision:1,policyId,policyVersion:policy.version,approvalReference:'fixture:suspend'});
    expect(await svc.dispatch(context,auth(),productId,suspend.commandId!)).toMatchObject({state:'delivered',reviewRequired:null});
    const restorePolicy=await svc.publishRestorationPolicy(context,auth(),productId,{action:'REACTIVATE',licenseId,policyId:'c06_restore',expectedVersion:0,enabled:true,approvalReference:'fixture:restore-policy'});
    const restore={action:'REACTIVATE',licenseId,invoiceId:next.invoiceId,operationId:randomUUID(),expectedRevision:2,policyId:restorePolicy.policy_id,policyVersion:restorePolicy.version,approvalReference:'fixture:restore',consentReference:'fixture:consent'};
    await control('authorize_reactivation',{tenantId:f.localTenantId,policyId:restorePolicy.policy_id,policyVersion:restorePolicy.version});
    await expect(svc.requestRestoration(context,auth(),productId,restore)).rejects.toThrow();
    await pool.query("UPDATE fmcc_billing_invoice SET status='paid' WHERE tenant_id=$1 AND id=$2",[tenant,next.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='received' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,next.invoiceId]);
    // A local paid flag alone is insufficient: provider still says OVERDUE.
    const noProof=await svc.requestRestoration(context,auth(),productId,restore);
    expect(noProof.state).toBe('needs_attention');expect(noProof.commandId).toBeNull();
    payments.set(next.paymentId,{invoiceId:next.invoiceId,customer:next.payer,amount:14990,status:'RECEIVED',dueDate});
    const q=await svc.requestRestoration(context,auth(),productId,restore);
    expect(q.state).toBe('pending');expect(q.commandId).not.toBeNull();
    expect(await svc.requestRestoration(context,auth(),productId,restore)).toEqual(q);
    expect((await snapshot(f)).subscription).toMatchObject({status:'PAST_DUE',planCode:'PRO'});
    loseApply=true;expect(await svc.dispatch(context,auth(),productId,q.commandId!)).toMatchObject({state:'unknown'});
    await expect(svc.retryExact(context,auth(),productId,q.commandId!)).rejects.toThrow('restoration_reconciliation_required');
    current=new Date(current.getTime()+10*60_000);await control('set_domain_clock',{now:current.getTime()});
    loseFence=true;expect(await svc.fenceRestoration(context,auth(),productId,q.commandId!)).toMatchObject({state:'unknown'});
    await expect(svc.requestRestoration(context,auth(),productId,{...restore,operationId:randomUUID()})).rejects.toThrow('prior_command_unresolved');
    current=new Date(current.getTime()+10*60_000);await control('set_domain_clock',{now:current.getTime()});
    expect(await svc.fenceRestoration(context,auth(),productId,q.commandId!)).toMatchObject({state:'superseded'});
    expect((await outbox(q.commandId!)).fence).toMatchObject({command_id:q.commandId});
    const fresh=await svc.requestRestoration(context,auth(),productId,{...restore,operationId:randomUUID()});
    expect(fresh.commandId).not.toBe(q.commandId);
    expect(await svc.dispatch(context,auth(),productId,fresh.commandId!)).toMatchObject({state:'delivered',reviewRequired:null});
    expect((await snapshot(f)).subscription).toMatchObject({status:'ACTIVE',planCode:'PRO',periodStart:f.end,periodEnd});
    expect((await pool.query("SELECT status,paid_through FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0]).toMatchObject({status:'active',paid_through:new Date(periodEnd)});
    const refundPolicy=await svc.publishRestorationPolicy(context,auth(),productId,{action:'REFUND_REVOKE',licenseId,policyId:'c06_refund',expectedVersion:0,enabled:true,approvalReference:'fixture:refund-policy'});
    await control('authorize_refund_revocation',{tenantId:f.localTenantId,policyId:refundPolicy.policy_id,policyVersion:refundPolicy.version});
    const refund={action:'REFUND_REVOKE',licenseId,invoiceId:next.invoiceId,operationId:randomUUID(),expectedRevision:3,policyId:refundPolicy.policy_id,policyVersion:refundPolicy.version,approvalReference:'fixture:reviewed-refund',consentReference:null};
    await expect(svc.requestRestoration(context,auth(),productId,{...refund,invoiceId:f.invoiceId})).rejects.toThrow();
    await expect(svc.requestRestoration(context,auth(),productId,refund)).rejects.toThrow();
    await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE tenant_id=$1 AND id=$2",[tenant,next.invoiceId]);
    await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,next.invoiceId]);
    expect((await svc.requestRestoration(context,auth(),productId,refund)).state).toBe('needs_attention');
    // Contradictory canonical status cannot turn partial or disputed money into a revocation.
    for(const evidence of [{status:'PARTIALLY_REFUNDED',refunds:[{status:'DONE',value:10}]},
      {status:'CHARGEBACK_REQUESTED',chargeback:{}},{status:'REFUNDED',refunds:[{status:'PENDING',value:149.90}]},
      {status:'REFUNDED',refunds:[{status:'DONE',value:10}]}]){
      payments.set(next.paymentId,{invoiceId:next.invoiceId,customer:next.payer,amount:14990,dueDate,...evidence});
      expect((await svc.requestRestoration(context,auth(),productId,refund)).state).toBe('needs_attention');
      expect((await snapshot(f)).subscription).toMatchObject({status:'ACTIVE'});
    }
    payments.set(next.paymentId,{invoiceId:next.invoiceId,customer:next.payer,amount:14990,status:'REFUNDED',dueDate,
      refunds:[{status:'DONE',value:49.90,dateCreated:'2026-12-02 10:00:00'},{status:'DONE',value:100,dateCreated:'2026-12-02 11:00:00'}]});
    const revoke=await svc.requestRestoration(context,auth(),productId,refund);expect(revoke.state).toBe('pending');
    loseReceipt=true;expect(await svc.dispatch(context,auth(),productId,revoke.commandId!)).toMatchObject({state:'unknown'});
    expect((await snapshot(f)).subscription).toMatchObject({status:'CANCELLED',periodStart:f.end,periodEnd});
    expect((await pool.query("SELECT status FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].status).toBe('active');
    current=new Date(current.getTime()+10*60_000);await control('set_domain_clock',{now:current.getTime()});
    expect(await svc.fenceRestoration(context,auth(),productId,revoke.commandId!)).toMatchObject({state:'delivered',reviewRequired:null});
    expect((await outbox(revoke.commandId!)).fence).toBeNull();
    expect((await pool.query("SELECT status FROM fmcc_billing_subscription WHERE id=$1",[f.subscriptionId])).rows[0].status).toBe('cancelled');
    const binding=(await pool.query("SELECT id,mapping_id,last_revision,lifecycle_status FROM fmcc_atende_native_license_binding WHERE id=$1",[licenseId])).rows[0];
    expect(binding).toEqual({id:licenseId,mapping_id:mappingId,last_revision:4,lifecycle_status:'CANCELLED'});
    expect(await svc.reconcile(context,auth(),productId,fresh.commandId!)).toMatchObject({state:'delivered',reviewRequired:null});
    expect(await svc.reconcile(context,auth(),productId,suspend.commandId!)).toMatchObject({state:'delivered',reviewRequired:null});
    await expect(svc.requestRestoration(context,auth(),productId,{...restore,operationId:randomUUID(),expectedRevision:4})).rejects.toThrow();
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_invoice WHERE tenant_id=$1 AND subscription_id=$2",[tenant,f.subscriptionId])).rows[0].n).toBe(2);
    expect((await snapshot(f)).receipts).toHaveLength(5);expect(applies).toBe(4);
  }finally{await control('set_domain_clock',{now:null});}
 });
 it('C06 worker recovers expired authorized refund command through signed fence and admits only one replacement',async()=>{
  const f=await fixture();await pool.query("UPDATE fmcc_billing_invoice SET period_end=$2 WHERE id=$1",[f.invoiceId,f.end]);
  const initial=await queued(f);await service().dispatch(context,proof(),productId,initial.commandId);
  const licenseId=initial.request.license_id;
  let current=new Date(),loseApply=true,loseFence=true,applies=0,fences=0;
  const auth=()=>({userId:context.userId,verifiedAt:current});
  const svc=new AtendeNativeLicenseService(repository,paymentClient,new AtendeLicenseTransport({fetcher:async(input,init)=>{
    const path=String(input),body=JSON.parse(String(init?.body)),target=body.license_id===licenseId;
    const apply=target&&path.endsWith('/apply'),fence=target&&path.endsWith('/fence');
    if(apply){applies++;if(loseApply){loseApply=false;throw Error('synthetic apply lost before receiver');}}
    if(fence)fences++;
    const response=await buffered(await fetch(input,init));
    if(fence&&loseFence){loseFence=false;throw Error('synthetic fence acknowledgement lost');}
    return response;
  }}),()=>current,{...env,FMCC_ATENDEVENDEIA_RESTORATION_ENABLED:'true',FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED:'true',
    FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED:'true',FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED:'true'});
  const policy=await svc.publishRestorationPolicy(context,auth(),productId,{action:'REFUND_REVOKE',licenseId,policyId:'automatic_refund',expectedVersion:0,enabled:true,approvalReference:'fixture:policy'});
  await control('authorize_refund_revocation',{tenantId:f.localTenantId,policyId:policy.policy_id,policyVersion:policy.version});
  const input={operationId:randomUUID(),licenseId,runAt:current.toISOString(),expiresAt:new Date(current.getTime()+86400000).toISOString(),approvalReference:'fixture:recovery',recoverExpired:true,
    operation:{kind:'RESTORATION',input:{action:'REFUND_REVOKE',operationId:randomUUID(),licenseId,invoiceId:f.invoiceId,expectedRevision:1,policyId:policy.policy_id,policyVersion:policy.version,approvalReference:'fixture:refund',consentReference:null}}};
  await svc.scheduleLifecycleJob(context,auth(),productId,input);
  await pool.query("UPDATE fmcc_billing_invoice SET status='refunded' WHERE id=$1",[f.invoiceId]);
  await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE invoice_id=$1",[f.invoiceId]);
  payments.set(f.paymentId,{invoiceId:f.invoiceId,customer:f.payer,amount:14990,status:'REFUNDED',refunds:[{status:'DONE',value:149.90}]});
  try{
    await control('set_domain_clock',{now:current.getTime()});
    const first=await svc.runWorker(),job=first.jobs?.find(j=>j.jobId===input.operationId);
    expect(job?.state).toBe('admitted');const commandId=job?.commandId;expect(commandId).toBeTruthy();
    expect((await outbox(commandId!)).state).toBe('unknown');expect(applies).toBe(1);
    expect((await snapshot(f)).subscription).toMatchObject({status:'ACTIVE'});
    current=new Date(current.getTime()+600001);await control('set_domain_clock',{now:current.getTime()});
    await svc.runWorker();expect((await outbox(commandId!)).state).toBe('unknown');expect(fences).toBe(1);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_lifecycle_job WHERE license_id=$1",[licenseId])).rows[0].n).toBe(1);
    current=new Date(current.getTime()+600001);await control('set_domain_clock',{now:current.getTime()});
    const second=await svc.runWorker();expect((await outbox(commandId!)).state).toBe('superseded');expect(fences).toBe(2);
    const child=second.recovery?.find(j=>j.state==='pending');expect(child?.jobId).toBeTruthy();
    const third=await svc.runWorker();expect(third.jobs).toEqual(expect.arrayContaining([expect.objectContaining({jobId:child!.jobId,state:'admitted'})]));
    expect((await snapshot(f)).subscription).toMatchObject({status:'CANCELLED'});expect(applies).toBe(2);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_billing_invoice WHERE subscription_id=$1",[f.subscriptionId])).rows[0].n).toBe(1);
    expect((await pool.query("SELECT count(*)::int n FROM fmcc_atende_native_lifecycle_job WHERE license_id=$1",[licenseId])).rows[0].n).toBe(2);
    await svc.runWorker();expect(applies).toBe(2);expect(fences).toBe(2);
  }finally{await control('set_domain_clock',{now:null});}
 });
 it('C06 scheduled cancellation uses the same native outbox and authenticates the terminal receipt in both runtimes',async()=>{
  const f=await fixture(),initial=await queued(f);await service().dispatch(context,proof(),productId,initial.commandId);
  const policyId='c06_cancel_after_coverage',licenseId=initial.request.license_id;
  const cancelEnv={...env,FMCC_ATENDEVENDEIA_CANCELLATION_ENABLED:'true'};
  let current=new Date();const auth=()=>({userId:context.userId,verifiedAt:current});
  const cancelService=new AtendeNativeLicenseService(repository,paymentClient,new AtendeLicenseTransport({fetcher:fetch}),()=>current,cancelEnv);
  const policy=await cancelService.publishCancellationPolicy(context,auth(),productId,{licenseId,policyId,expectedVersion:0,enabled:true,approvalReference:'fixture:cancel-policy'});
  await control('authorize_cancellation',{tenantId:f.localTenantId,policyId,policyVersion:policy.version});
  const input={licenseId,operationId:randomUUID(),expectedRevision:1,effectiveAt:f.end,policyId,policyVersion:policy.version,approvalReference:'fixture:cancel',consentReference:'fixture:customer-consent'};
  const q=await cancelService.scheduleCancellation(context,auth(),productId,input);
  expect(await cancelService.scheduleCancellation(context,auth(),productId,input)).toEqual(q);
  expect((await outbox(q.commandId)).invoice_id).toBeNull();
  await expect(cancelService.dispatch(context,auth(),productId,q.commandId)).rejects.toThrow('apply_backoff_required');
  expect((await snapshot(f)).subscription).toMatchObject({status:'ACTIVE'});
  current=new Date(f.end);
  try{
   await control('set_domain_clock',{now:current.getTime()});
   const delivered=await cancelService.dispatch(context,auth(),productId,q.commandId);
   expect(delivered).toMatchObject({state:'delivered',reviewRequired:null});
   const remote=await snapshot(f);expect(remote.subscription).toMatchObject({status:'CANCELLED',periodEnd:f.end});
   expect(remote.state).toMatchObject({revision:2});
   expect(remote.receipts).toHaveLength(2);
   const local=await outbox(q.commandId);expect(local.receipt).toMatchObject({revision:2,projection_sha256:(remote.state as {projectionSha256:string}).projectionSha256});
   expect((await pool.query("SELECT status FROM fmcc_billing_subscription WHERE tenant_id=$1 AND id=$2",[tenant,f.subscriptionId])).rows[0].status).toBe('cancelled');
   expect(await cancelService.reconcile(context,auth(),productId,q.commandId)).toMatchObject({state:'delivered',reviewRequired:null});
   expect((await snapshot(f)).receipts).toHaveLength(2);
  }finally{await control('set_domain_clock',{now:null});}
 });
 it('preserves application evidence while marking a refund that occurs during actual delivery',async()=>{
  const f=await fixture(),q=await queued(f);
  const refund:typeof fetch=async(input,init)=>{const response=await buffered(await fetch(input,init));
   await pool.query("UPDATE fmcc_billing_provider_payment SET status='refunded' WHERE tenant_id=$1 AND invoice_id=$2",[tenant,f.invoiceId]);return response;};
  expect(await service(refund).dispatch(context,proof(),productId,q.commandId)).toMatchObject({state:'delivered',reviewRequired:'canonical_changed_after_delivery'});
  expect((await snapshot(f)).subscription).toMatchObject({status:'ACTIVE',source:'COMMAND_C04'});
  expect((await outbox(q.commandId)).receipt.command_id).toBe(q.commandId);
 });
 it('reports projection divergence separately from durable application and rejects a revoked binding',async()=>{
  const f=await fixture(),q=await queued(f);await service().dispatch(context,proof(),productId,q.commandId);
  await control('tamper_projection',{tenantId:f.localTenantId});
  expect(await service().reconcile(context,proof(),productId,q.commandId)).toMatchObject({state:'delivered',reviewRequired:'current_projection_diverged'});
  expect((await outbox(q.commandId)).current_projection.integrity).toBe('MISMATCH');
  const revoked=await fixture(),r=await queued(revoked);await control('revoke_binding',{tenantId:revoked.localTenantId});
  expect((await service().dispatch(context,proof(),productId,r.commandId)).state).toBe('unknown');
  expect((await snapshot(revoked)).subscription).toBeNull();
 });
 it('expires private sender authorization before I/O and never falls back to C08 keys',async()=>{
  const f=await fixture(),q=await queued(f),before=readFileSync(registry),config=JSON.parse(before.toString());
  config.bindings[0].expiresAt=new Date(Date.now()-1000).toISOString();writeFileSync(registry,JSON.stringify(config));let calls=0;
  try{expect((await service(async(input,init)=>{calls++;return fetch(input,init);}).dispatch(context,proof(),productId,q.commandId)).state).toBe('unknown');
   expect(calls).toBe(0);expect((await snapshot(f)).subscription).toBeNull();
  }finally{writeFileSync(registry,before);}
 });
});
