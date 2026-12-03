/** Disposable test-only PSP. No credential or network access. The production
 * readback adapter receives this fetch implementation only in test composition. */
export type SyntheticPayment = {id:string;customer:string;invoiceId:string;amountMinor:number;status:"RECEIVED"|"PENDING"|"OVERDUE"|"REFUNDED"};
type RefundRequest={operationId:string;paymentId:string;customer:string;invoiceId:string;amountMinor:number};
export class AtendeC06RefundSimulator {
  private readonly payments=new Map<string,SyntheticPayment>();
  private readonly operations=new Map<string,RefundRequest>();
  private readonly refundByPayment=new Map<string,string>();
  private loseNextResponse=false;
  constructor(payments:readonly SyntheticPayment[]){
    for(const p of payments){
      if(!/^pay_[A-Za-z0-9_-]{1,128}$/.test(p.id)||!/^cus_[A-Za-z0-9_-]{1,128}$/.test(p.customer)||
        !Number.isSafeInteger(p.amountMinor)||p.amountMinor<=0||this.payments.has(p.id))throw Error("synthetic_payment_invalid");
      this.payments.set(p.id,{...p});
    }
  }
  faultAfterCommit(){this.loseNextResponse=true;}
  refund(input:RefundRequest){
    const p=this.payments.get(input.paymentId),prior=this.operations.get(input.operationId);
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(input.operationId)||
      !p||p.customer!==input.customer||p.invoiceId!==input.invoiceId||p.amountMinor!==input.amountMinor)throw Error("synthetic_refund_scope_denied");
    const key=JSON.stringify([input.paymentId,input.customer,input.invoiceId,input.amountMinor]);
    if(prior){
      if(JSON.stringify([prior.paymentId,prior.customer,prior.invoiceId,prior.amountMinor])!==key)throw Error("synthetic_refund_operation_conflict");
      return {operationId:input.operationId,state:"REFUNDED" as const,replayed:true};
    }
    if(p.status!=="RECEIVED"||this.refundByPayment.has(p.id))throw Error("synthetic_refund_not_admitted");
    // Simulate the atomic provider commit before a possible lost response.
    this.operations.set(input.operationId,{...input});this.refundByPayment.set(p.id,input.operationId);p.status="REFUNDED";
    if(this.loseNextResponse){this.loseNextResponse=false;throw Error("synthetic_refund_response_lost");}
    return {operationId:input.operationId,state:"REFUNDED" as const,replayed:false};
  }
  refundCount(){return this.operations.size;}
  readonly fetch:typeof fetch=async(input,init)=>{
    const url=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url);
    const headers=new Headers(init?.headers);
    if(url.origin!=="https://api-sandbox.asaas.com"||url.search||url.hash||
      (init?.method??"GET")!=="GET"||headers.get("access_token")!=="synthetic-c06-refund-only-key")
      throw Error("synthetic_only_no_network");
    const match=/^\/v3\/payments\/(pay_[A-Za-z0-9_-]{1,128})$/.exec(url.pathname);
    const p=match?this.payments.get(match[1]):undefined;
    if(!p)return new Response("{}",{status:404});
    return new Response(JSON.stringify({id:p.id,customer:p.customer,externalReference:p.invoiceId,
      value:p.amountMinor/100,billingType:"PIX",deleted:false,status:p.status,
      refunds:p.status==="REFUNDED"?[{status:"DONE",value:p.amountMinor/100,id:this.refundByPayment.get(p.id)}]:[]}),{status:200,headers:{"content-type":"application/json"}});
  };
}
