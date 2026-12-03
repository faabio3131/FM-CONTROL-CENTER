import { randomUUID } from "node:crypto";
import type { StepUpProof } from "@/application/security/password-step-up";
import type { TenantContext } from "@/domain/security/tenant-context";
import { AtendeLicenseDenied, deny, nativeUuid, parseAtendeMapping, parseAtendePrepare, requireAtendeLicenseAuthority } from "@/domain/billing/atende-native-license";
import { ATENDE_LICENSE_MAX_APPLY_ATTEMPTS, ATENDE_LICENSE_MAX_RECEIPT_ATTEMPTS } from "@/domain/billing/atende-native-license";
import type { AtendeLicenseTransportPort } from "@/infrastructure/integration/atendevendeia-license-transport";
import type { PostgresAtendeLicenseRepository, LifecycleJobRow } from "@/infrastructure/billing/postgres-atende-license-repository";
import type { AtendePaymentReadbackPort } from "@/domain/billing/atende-payment-readback";
import { parseAtendeSuspendPolicy, parseAtendeSuspendDue, parseAtendeSuspension, parseAtendeRetireSuspension } from "@/domain/billing/atende-native-suspension";
import { parseAtendeMigration,parseAtendeMigrationPolicy,parseAtendeMigrationRetire,parseAtendeMigrationReplace } from "@/domain/billing/atende-native-migration";
import { parseLifecycleJob,parseLifecycleJobCancel } from "@/domain/billing/atende-native-lifecycle-job";
import { parseRestoration,parseRestorationPolicy,parseRestorationRetire } from "@/domain/billing/atende-native-restoration";
import { parseAtendeCancellation, parseAtendeCancellationPolicy } from "@/domain/billing/atende-native-lifecycle";
import { COMMAND_LICENSE_TRANSITION_SCHEMA, type CommandLicenseKind } from "@/domain/integration/atendevendeia-license-contract";

/** Native identity and decisions live here. The scoped Asaas port only reads
 * canonical payment evidence; it never grants a license or mutates money. */
export class AtendeNativeLicenseService {
  constructor(private readonly repository: PostgresAtendeLicenseRepository,
    private readonly payments: AtendePaymentReadbackPort, private readonly transport: AtendeLicenseTransportPort,
    private readonly clock: () => Date = () => new Date(), private readonly env: NodeJS.ProcessEnv = process.env) {}
  private authority(context: TenantContext, productId: string, proof?: StepUpProof, write = true): void {
    requireAtendeLicenseAuthority(context, write, proof, this.clock()); nativeUuid(productId);
  }
  async inspect(context: TenantContext, productId: string) {
    this.authority(context, productId, undefined, false);
    return { ...(await this.repository.inspect(context, productId)),
      capabilities: { deliveryEnabled: this.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED === "true",
        verificationEnabled: this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED === "true",
        workerEnabled: this.env.FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED === "true", renewalInvoiceEnabled: this.env.FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED === "true",
        cancellationEnabled: this.env.FMCC_ATENDEVENDEIA_CANCELLATION_ENABLED === "true",
        suspensionEnabled: this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED === "true",
        migrationEnabled: this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED === "true",
        restorationEnabled: this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED === "true",
        jobsEnabled: this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED === "true",
        recoveryEnabled: this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED === "true",
        maxApplyAttempts: ATENDE_LICENSE_MAX_APPLY_ATTEMPTS, maxReceiptAttempts: ATENDE_LICENSE_MAX_RECEIPT_ATTEMPTS } };
  }
  async publishMigrationPolicy(context:TenantContext,proof:StepUpProof,productId:string,input:unknown){
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true")deny("migration_disabled",503);
    return this.repository.publishMigrationPolicy(context,productId,parseAtendeMigrationPolicy(input));
  }
  async prepareMigration(context:TenantContext,proof:StepUpProof,productId:string,input:unknown){
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true")deny("migration_disabled",503);
    return this.repository.prepareMigration(context,productId,parseAtendeMigration(input),this.clock());
  }
  async retireMigration(context:TenantContext,proof:StepUpProof,productId:string,input:unknown){
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true")deny("migration_disabled",503);
    return this.repository.retireUnsentMigration(context,productId,parseAtendeMigrationRetire(input),this.clock());
  }
  async replaceMigration(context:TenantContext,proof:StepUpProof,productId:string,input:unknown){
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true")deny("migration_disabled",503);
    return this.repository.replaceMigration(context,productId,parseAtendeMigrationReplace(input),this.clock());
  }
  async verifyMigration(context:TenantContext,proof:StepUpProof,productId:string,decisionId:string){
    this.authority(context,productId,proof);nativeUuid(decisionId);
    return this.verifyMigrationApproved(context,productId,decisionId,async()=>this.authority(context,productId,proof));
  }
  private async verifyMigrationApproved(context:TenantContext,productId:string,decisionId:string,authority:()=>Promise<void>,job?:LifecycleJobRow){
    await authority();
    if(this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true")deny("migration_disabled",503);
    if(this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED!=="true")deny("payment_readback_disabled",503);
    const admission=await this.repository.claimMigration(context,productId,decisionId,this.clock());
    if(admission.result)return admission.result;
    const claim=admission.claim,c=claim.canonical;
    let outcome="needs_attention",timer:ReturnType<typeof setTimeout>|undefined;
    try{outcome=await Promise.race([this.payments.read({tenantId:context.tenantId,gatewayAccountId:c.gateway_account_id,
      provider:"asaas",environment:c.gateway_environment,secretRef:c.gateway_secret_ref},{paymentId:c.payment_id,invoiceId:c.invoice_id,
      providerCustomerRef:c.provider_customer_ref,amountMinor:Number(c.invoice_amount),currency:c.currency}),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("readback_deadline")),10000);})]);}
    catch{outcome="needs_attention";}finally{if(timer)clearTimeout(timer);}
    try{await authority();}catch{outcome="needs_attention";}
    if(this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true"||this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED!=="true")outcome="needs_attention";
    return this.repository.completeMigration(context,claim,outcome,this.clock(),job);
  }
  /** Explicit FM authority; no refund issuance or new invoice. */
  async publishRestorationPolicy(context:TenantContext,proof:StepUpProof,productId:string,value:unknown){
    this.authority(context,productId,proof);const input=parseRestorationPolicy(value);
    if(this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED!=="true")deny("restoration_disabled",503);
    return this.repository.publishRestorationPolicy(context,productId,input);
  }
  async retireRestoration(context:TenantContext,proof:StepUpProof,productId:string,value:unknown){
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED!=="true")deny("restoration_disabled",503);
    return this.repository.retireUnsentRestoration(context,productId,parseRestorationRetire(value),this.clock());
  }
  async requestRestoration(context:TenantContext,proof:StepUpProof,productId:string,value:unknown){
    this.authority(context,productId,proof);
    return this.requestRestorationApproved(context,productId,value,async()=>this.authority(context,productId,proof));
  }
  private async requestRestorationApproved(context:TenantContext,productId:string,value:unknown,authority:()=>Promise<void>,job?:LifecycleJobRow){
    await authority();const input=parseRestoration(value);
    if(this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED!=="true")deny("restoration_disabled",503);
    if(this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED!=="true")deny("payment_readback_disabled",503);
    const admission=await this.repository.claimRestoration(context,productId,input,this.clock());
    if(admission.result)return admission.result;
    const claim=admission.claim,c=claim.canonical;
    let outcome="needs_attention",timer:ReturnType<typeof setTimeout>|undefined;
    try{outcome=await Promise.race([this.payments.read({tenantId:context.tenantId,gatewayAccountId:c.gateway_account_id,provider:"asaas",
      environment:c.gateway_environment,secretRef:c.gateway_secret_ref},{paymentId:c.payment_id,invoiceId:c.invoice_id,
      providerCustomerRef:c.provider_customer_ref,amountMinor:Number(c.invoice_amount),currency:c.currency}),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("readback_deadline")),10000);})]);}
    catch{outcome="needs_attention";}finally{if(timer)clearTimeout(timer);}
    try{await authority();}catch{outcome="needs_attention";}
    if(this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED!=="true"||this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED!=="true")outcome="needs_attention";
    return this.repository.completeRestoration(context,claim,outcome,this.clock(),job);
  }
  async scheduleLifecycleJob(context:TenantContext,proof:StepUpProof,productId:string,value:unknown){
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED!=="true")deny("lifecycle_jobs_disabled",503);
    const input=parseLifecycleJob(value);
    if(input.recoverExpired&&this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED!=="true")deny("lifecycle_recovery_disabled",503);
    return this.repository.scheduleLifecycleJob(context,productId,input,this.clock());
  }
  async disableLifecycleRecovery(context:TenantContext,proof:StepUpProof,productId:string,value:unknown){
    this.authority(context,productId,proof);
    return this.repository.disableLifecycleRecovery(context,productId,parseLifecycleJobCancel(value),this.clock());
  }
  async cancelLifecycleJob(context:TenantContext,proof:StepUpProof,productId:string,value:unknown){
    this.authority(context,productId,proof);
    return this.repository.cancelLifecycleJob(context,productId,parseLifecycleJobCancel(value),this.clock());
  }
  async publishMapping(context: TenantContext, proof: StepUpProof, productId: string, input: unknown) {
    this.authority(context, productId, proof);
    return this.repository.publishMapping(context, productId, parseAtendeMapping(input));
  }
  async prepare(context: TenantContext, proof: StepUpProof, productId: string, input: unknown) {
    this.authority(context, productId, proof);
    return this.repository.prepare(context, productId, parseAtendePrepare(input), this.clock());
  }
  async publishSuspendPolicy(context:TenantContext,proof:StepUpProof,productId:string,input:unknown) {
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED!=="true")deny("suspension_disabled",503);
    return this.repository.publishSuspendPolicy(context,productId,parseAtendeSuspendPolicy(input));
  }
  async publishSuspendDue(context:TenantContext,proof:StepUpProof,productId:string,input:unknown) {
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED!=="true")deny("suspension_disabled",503);
    return this.repository.publishSuspendDue(context,productId,parseAtendeSuspendDue(input));
  }
  async retireSuspension(context:TenantContext,proof:StepUpProof,productId:string,input:unknown) {
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED!=="true")deny("suspension_disabled",503);
    return this.repository.retireUnsentSuspension(context,productId,parseAtendeRetireSuspension(input),this.clock());
  }
  async requestSuspension(context:TenantContext,proof:StepUpProof,productId:string,input:unknown) {
    this.authority(context,productId,proof);
    return this.requestSuspensionApproved(context,productId,input,async()=>this.authority(context,productId,proof));
  }
  private async requestSuspensionApproved(context:TenantContext,productId:string,input:unknown,authority:()=>Promise<void>,job?:LifecycleJobRow){
    await authority();
    if(this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED!=="true")deny("suspension_disabled",503);
    if(this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED!=="true")deny("payment_readback_disabled",503);
    const admission=await this.repository.claimSuspension(context,productId,parseAtendeSuspension(input),this.clock());
    if(admission.result)return admission.result;
    const claim=admission.claim,c=claim.canonical;
    let outcome="needs_attention",timer:ReturnType<typeof setTimeout>|undefined;
    try{
      outcome=await Promise.race([this.payments.read({tenantId:context.tenantId,gatewayAccountId:c.gateway_account_id,
        provider:"asaas",environment:c.gateway_environment,secretRef:c.gateway_secret_ref},{paymentId:c.payment_id,
        invoiceId:c.invoice_id,providerCustomerRef:c.provider_customer_ref,amountMinor:Number(c.invoice_amount),currency:c.currency,dueDate:claim.dueDate}),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("readback_deadline")),10000);})]);
    }catch{outcome="needs_attention";}finally{if(timer)clearTimeout(timer);}
    try{await authority();}catch{outcome="needs_attention";}
    if(this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED!=="true"||this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED!=="true")outcome="needs_attention";
    return this.repository.completeSuspension(context,claim,outcome,this.clock(),job);
  }
  async publishCancellationPolicy(context: TenantContext, proof: StepUpProof, productId: string, input: unknown) {
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_CANCELLATION_ENABLED!=="true")deny("cancellation_disabled",503);
    return this.repository.publishCancellationPolicy(context,productId,parseAtendeCancellationPolicy(input));
  }
  async scheduleCancellation(context: TenantContext, proof: StepUpProof, productId: string, input: unknown) {
    this.authority(context,productId,proof);
    if(this.env.FMCC_ATENDEVENDEIA_CANCELLATION_ENABLED!=="true")deny("cancellation_disabled",503);
    return this.repository.scheduleCancellation(context,productId,parseAtendeCancellation(input),this.clock());
  }
  async verifyAndQueue(context: TenantContext, proof: StepUpProof, productId: string, decisionId: string) {
    this.authority(context, productId, proof); nativeUuid(decisionId);
    return this.verifyGrantApproved(context,productId,decisionId,async()=>this.authority(context,productId,proof));
  }
  private async verifyGrantApproved(context:TenantContext,productId:string,decisionId:string,authority:()=>Promise<void>,job?:LifecycleJobRow,renewalRecoveryJobId?:string){
    await authority();
    if (this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED !== "true") deny("payment_readback_disabled", 503);
    const claim = renewalRecoveryJobId?await this.repository.claimProof(context,productId,decisionId,this.clock(),renewalRecoveryJobId):await this.repository.claimProof(context, productId, decisionId, this.clock());
    const c = claim.canonical; let outcome = "needs_attention";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      outcome = await Promise.race([this.payments.read({ tenantId: context.tenantId,
        gatewayAccountId: c.gateway_account_id, provider: "asaas", environment: c.gateway_environment,
        secretRef: c.gateway_secret_ref }, { paymentId: c.payment_id, invoiceId: c.invoice_id,
        providerCustomerRef: c.provider_customer_ref, amountMinor: Number(c.invoice_amount), currency: c.currency }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("readback_deadline")), 10_000); })]);
    } catch { outcome = "needs_attention"; } finally { if (timer) clearTimeout(timer); }
    try{await authority();}catch{outcome="needs_attention";}
    if (this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED !== "true") outcome = "needs_attention";
    return this.repository.completeProof(context, claim, outcome, this.clock(),job);
  }
  async dispatch(context: TenantContext, proof: StepUpProof, productId: string, commandId: string) {
    this.authority(context, productId, proof); nativeUuid(commandId);
    return this.deliver(context, productId, commandId, "apply");
  }
  async reconcile(context: TenantContext, proof: StepUpProof, productId: string, commandId: string) {
    this.authority(context, productId, proof); nativeUuid(commandId);
    return this.deliver(context, productId, commandId, "receipt");
  }
  async fenceSuspension(context:TenantContext,proof:StepUpProof,productId:string,commandId:string) {
    this.authority(context,productId,proof);nativeUuid(commandId);
    if(this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED!=="true")deny("suspension_disabled",503);
    return this.deliver(context,productId,commandId,"fence",false,()=>this.authority(context,productId,proof),"SUSPEND");
  }
  async fenceMigration(context:TenantContext,proof:StepUpProof,productId:string,commandId:string){
    this.authority(context,productId,proof);nativeUuid(commandId);
    if(this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true")deny("migration_disabled",503);
    return this.deliver(context,productId,commandId,"fence",false,()=>this.authority(context,productId,proof),"MIGRATE_PLAN");
  }
  async fenceRestoration(context:TenantContext,proof:StepUpProof,productId:string,commandId:string){
    this.authority(context,productId,proof);nativeUuid(commandId);
    if(this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED!=="true")deny("restoration_disabled",503);
    return this.deliver(context,productId,commandId,"fence",false,()=>this.authority(context,productId,proof),"RESTORATION");
  }
  async retryExact(context: TenantContext, proof: StepUpProof, productId: string, commandId: string) {
    this.authority(context, productId, proof); nativeUuid(commandId);
    return this.deliver(context, productId, commandId, "apply", true);
  }
  private async deliver(context: TenantContext, productId: string, commandId: string, kind: CommandLicenseKind, retryExact = false, verifyAuthority?:()=>void|Promise<void>,fenceAction?:"SUSPEND"|"MIGRATE_PLAN"|"RESTORATION") {
    if (this.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED !== "true") deny("sender_disabled", 503);
    let claim;
    try { claim = await this.repository.claimDelivery(context, productId, commandId, kind, this.clock(), retryExact, this.env.FMCC_ATENDEVENDEIA_CANCELLATION_ENABLED==="true",this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED==="true"&&(kind!=="fence"||fenceAction==="SUSPEND"),this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED==="true"&&(kind!=="fence"||fenceAction==="MIGRATE_PLAN"),this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED==="true"&&(kind!=="fence"||fenceAction==="RESTORATION")); }
    catch (error) {
      if (kind === "apply" && error instanceof AtendeLicenseDenied && !["apply_backoff_required","transition_not_due","cancellation_disabled","suspension_disabled","suspension_reconciliation_required","migration_disabled","migration_reconciliation_required","restoration_disabled","restoration_reconciliation_required"].includes(error.code))
        await this.repository.blockBeforeDelivery(context, productId, commandId, error.code);
      throw error;
    }
    let result = null;
    try {
      result = await this.transport.exchange(kind, claim.source, claim.outbox.body, async (postIO = false) => {
        await verifyAuthority?.();
        if(kind==="fence"&&(fenceAction==="RESTORATION"?this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED!=="true":fenceAction==="MIGRATE_PLAN"?this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true":this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED!=="true"))deny("fence_disabled",503);
        if (this.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED !== "true") deny("sender_disabled", 503);
        if(kind==="apply"&&!postIO&&claim.apply.schema_version===COMMAND_LICENSE_TRANSITION_SCHEMA){
          if(claim.apply.action==="CANCEL"&&this.env.FMCC_ATENDEVENDEIA_CANCELLATION_ENABLED!=="true")deny("cancellation_disabled",503);
          if(["REACTIVATE","REFUND_REVOKE"].includes(claim.apply.action)&&this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED!=="true")deny("restoration_disabled",503);
          if(claim.apply.action==="MIGRATE_PLAN"&&this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED!=="true")deny("migration_disabled",503);
          if(claim.apply.action==="SUSPEND"&&this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED!=="true")deny("suspension_disabled",503);
        }
        await this.repository.revalidateDelivery(context, claim, this.clock(), postIO);
      });
    } catch { /* No error response, timeout or failed post-I/O fence proves absence of commit. */ }
    try { return await this.repository.finishDelivery(context, claim, result, this.clock()); }
    catch (error) {
      try { await this.repository.markDeliveryUncertain(context, claim); }
      catch { /* If persistence is unavailable, the durable lease still prevents blind resend. */ }
      throw error;
    }
  }
  /** Called exclusively by the dedicated authenticated internal route. The caller
   * cannot supply a tenant, actor, URL, command body or arbitrary retry policy. */
  async runWorker() {
    if (this.env.FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED !== "true" ||
      this.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED !== "true") deny("worker_disabled", 503);
    const tenantId = this.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID;
    if (!tenantId) deny("worker_unconfigured", 503);
    const context: TenantContext = { tenantId, userId: "system-atende-license-worker", role: "owner", correlationId: randomUUID() };
    await this.repository.workerStarted(context);
    const jobs:{jobId:string;state:string;commandId:string|null}[]=[];
    if(this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED==="true"&&this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED==="true"){
      // A bounded batch is authorized by persisted exact intent, never by a synthetic user password.
      for(let n=0;n<3;n++){
        if(this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED!=="true"||this.env.FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED!=="true")break;
        const job=await this.repository.claimLifecycleJob(context,this.clock());if(!job)break;
        let error:string|null=null;
        try{
          const authority=async()=>{
            if(this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED!=="true"||this.env.FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED!=="true"||
              this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED!=="true"||this.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED!=="true")deny("lifecycle_jobs_disabled",503);
            if(await this.repository.revalidateLifecycleJob(context,job,this.clock()))deny("lifecycle_job_command_exists");
          };
          const existing=await this.repository.revalidateLifecycleJob(context,job,this.clock());
          if(!existing){
            const op=job.input.operation;
            const result=op.kind==="RENEW_PROOF"?await this.verifyGrantApproved(context,job.product_id,op.decisionId,authority,job):
              op.kind==="MIGRATION_PROOF"?await this.verifyMigrationApproved(context,job.product_id,op.decisionId,authority,job):
              op.kind==="SUSPEND"?await this.requestSuspensionApproved(context,job.product_id,op.input,authority,job):
              op.kind==="RESTORATION"?await this.requestRestorationApproved(context,job.product_id,op.input,authority,job):deny("lifecycle_job_invalid");
            if(!result.commandId)error="financial_evidence_pending";
          }
        }catch(e){error=e instanceof AtendeLicenseDenied?e.code:"lifecycle_job_unavailable";}
        try{jobs.push(await this.repository.finishLifecycleJob(context,job,this.clock(),error));}
        catch{jobs.push({jobId:job.id,state:"unknown",commandId:null});}
      }
    }
    const results: { commandId: string; state: string }[] = [];
    for (const item of await this.repository.pending(tenantId,10,this.clock(),this.env.FMCC_ATENDEVENDEIA_CANCELLATION_ENABLED==="true",this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED==="true",this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED==="true",this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED==="true")) {
      try { results.push(await this.deliver(context, item.productId, item.id, "apply")); }
      catch {
        let state = "unknown";
        try { state = await this.repository.observeWorkerOutcome(tenantId, item.productId, item.id); } catch { /* No evidence of outcome. */ }
        results.push({ commandId: item.id, state });
      }
    }
    // Separate explicit opt-in. An uncertain delivery can be resolved only
    // by authenticated receipt readback, never by an automated second apply.
    if (this.env.FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED === "true") {
      for (const item of await this.repository.reconciliationPending(tenantId, this.clock())) {
        if (this.env.FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED !== "true" ||
          this.env.FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED !== "true") break;
        try { results.push(await this.deliver(context, item.productId, item.id, "receipt")); }
        catch {
          let state = "unknown";
          try { state = await this.repository.observeWorkerOutcome(tenantId, item.productId, item.id); } catch { /* Preserve uncertainty. */ }
          results.push({ commandId: item.id, state });
        }
      }
    }
    const recovery:{jobId:string;state:string}[]=[];
    const recoveryEnabled=()=>this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_RECOVERY_ENABLED==="true"&&this.env.FMCC_ATENDEVENDEIA_LIFECYCLE_JOBS_ENABLED==="true"&&
      this.env.FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED==="true"&&this.env.FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED==="true"&&
      this.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED==="true"&&this.env.FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED==="true";
    if(recoveryEnabled()){
      for(const item of await this.repository.renewalRecoveryPending(tenantId,this.clock())){
        if(!recoveryEnabled())break;
        try{
          const authority=async()=>{if(!recoveryEnabled())deny("lifecycle_recovery_disabled",503);};
          const result=await this.verifyGrantApproved(context,item.productId,item.decisionId,authority,undefined,item.jobId);
          if(result.commandId!==item.commandId)deny("financial_evidence_pending");
          recovery.push({jobId:item.jobId,state:result.state});
        }catch(e){
          try{await this.repository.recordRecoveryFailure(context,item.productId,item.jobId,this.clock(),e instanceof AtendeLicenseDenied?e.code:"lifecycle_recovery_unavailable");}
          catch{/* No success is inferred from failed audit storage. */}
          recovery.push({jobId:item.jobId,state:"needs_attention"});
        }
      }
      for(const item of await this.repository.recoveryPending(tenantId,this.clock())){
        const actionEnabled=()=>item.action==="SUSPEND"?this.env.FMCC_ATENDEVENDEIA_SUSPENSION_ENABLED==="true":
          item.action==="MIGRATE_PLAN"?this.env.FMCC_ATENDEVENDEIA_MIGRATION_ENABLED==="true":this.env.FMCC_ATENDEVENDEIA_RESTORATION_ENABLED==="true";
        if(!recoveryEnabled())break;if(!actionEnabled())continue;
        const authority=async()=>{if(!recoveryEnabled()||!actionEnabled())deny("lifecycle_recovery_disabled",503);
          await this.repository.revalidateRecovery(context,item.productId,item.jobId,item.commandId,this.clock());};
        try{
          await authority();
          if(item.attempted&&!item.retired){
            const result=await this.deliver(context,item.productId,item.commandId,"fence",false,authority,item.action==="SUSPEND"?"SUSPEND":item.action==="MIGRATE_PLAN"?"MIGRATE_PLAN":"RESTORATION");
            results.push(result);
            if(result.state!=="superseded")continue;
          }
          await authority();
          recovery.push(await this.repository.recoverExpiredJob(context,item.productId,item.jobId,item.commandId,this.clock()));
        }catch(e){
          try{await this.repository.recordRecoveryFailure(context,item.productId,item.jobId,this.clock(),e instanceof AtendeLicenseDenied?e.code:"lifecycle_recovery_unavailable");}
          catch{/* No successful operation is inferred if audit storage is unavailable. */}
          recovery.push({jobId:item.jobId,state:"needs_attention"});
        }
      }
    }
    return { processed: results.length, results, ...(jobs.length?{jobs}:{}),...(recovery.length?{recovery}:{}) };
  }
}
