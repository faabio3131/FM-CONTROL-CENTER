"use client";
import {useRef,useState,type FormEvent} from "react";
import type {RestorationAction,RestorationInput,RestorationPolicyInput,RestorationRetireInput} from "@/domain/billing/atende-native-restoration";
import {dateLabel,deliveryLabels,moneyLabel,type AtendeLicenseView} from "./license-view";
import styles from "./licenses.module.css";
type Request={action:"publish_restoration_policy";input:RestorationPolicyInput}|{action:"request_restoration";input:RestorationInput}|{action:"retire_restoration";input:RestorationRetireInput};
type Review={request:Request;details:{label:string;value:string}[]};
const label=(action:RestorationAction)=>action==="REACTIVATE"?"Reativação":"Revogação por reembolso";
export function RestorationPanel({productId,view,canWrite,locked,onRefresh}:{productId:string;view:AtendeLicenseView;canWrite:boolean;locked:boolean;onRefresh:()=>Promise<void>}){
 const [action,setAction]=useState<RestorationAction>("REACTIVATE"),[license,setLicense]=useState(""),[policyId,setPolicyId]=useState(""),
 [enabled,setEnabled]=useState(false),[approval,setApproval]=useState(""),[consent,setConsent]=useState(""),[review,setReview]=useState<Review|null>(null),
 [password,setPassword]=useState(""),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false),
 [feedback,setFeedback]=useState<{error:boolean;message:string}|null>(null);
 const inFlight=useRef(false),data=view.restoration;
 const writable=!!(data&&!data.truncated&&canWrite&&view.capabilities.restorationEnabled&&!view.truncated.commands);
 const options=data?.bindings.filter(b=>b.action===action&&b.lifecycle_status!=="CANCELLED"&&!b.review_required)??[];
 const b=options.find(x=>x.id===license),eligible=writable&&!locked&&!busy&&!!b;
 const latest=data?.decisions.find(d=>d.license_id===license&&d.action===action&&d.input.expectedRevision===b?.last_revision&&d.proof_state!=="superseded");
 const command=view.commands.find(c=>c.id===latest?.command_id);
 const canRequest=!!(eligible&&b?.enabled&&b.version&&b.policy_id&&b.invoice_id&&view.capabilities.verificationEnabled&&
  (action==="REACTIVATE"?b.lifecycle_status==="PAST_DUE"&&b.invoice_status==="paid"&&b.payment_status==="received"&&!!b.invoice_period_end&&Date.parse(b.invoice_period_end)>view.observedAt:
  b.lifecycle_status==="ACTIVE"&&b.invoice_status==="refunded"&&b.payment_status==="refunded")&&(!latest||(!command&&latest.proof_state==="needs_attention")));
 const open=(request:Request,details:Review["details"])=>{setReview({request,details});setPassword("");setFeedback(null);setUncertain(false);};
 const details=()=>[{label:"Operação",value:label(action)},{label:"Licença",value:b?.id??""},{label:"Revisão",value:String(b?.last_revision??0)},
 {label:"Fatura vinculada",value:b?.invoice_id??"Não se aplica"},{label:"Valor da fatura",value:b?.amount_minor?moneyLabel(b.amount_minor,"BRL"):"Indisponível"},
 {label:"Aprovação FM",value:approval}];
 function policy(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!eligible||!b||!approval.trim()||!(b.policy_id??policyId).trim())return;
  open({action:"publish_restoration_policy",input:{action,licenseId:b.id,policyId:b.policy_id??policyId,expectedVersion:b.version??0,enabled,approvalReference:approval}},
   [...details(),{label:"Autorização",value:enabled?"Habilitada":"Desabilitada"}]);
 }
 function request(){
  if(!canRequest||!b||!approval.trim()||(action==="REACTIVATE"&&!consent.trim()))return;
  const input:RestorationInput=latest?latest.input:{action,operationId:crypto.randomUUID(),licenseId:b.id,invoiceId:b.invoice_id!,expectedRevision:b.last_revision,
   policyId:b.policy_id!,policyVersion:b.version!,approvalReference:approval,consentReference:action==="REACTIVATE"?consent:null};
  open({action:"request_restoration",input},[...details().filter(d=>d.label!=="Aprovação FM"),{label:"Aprovação da decisão",value:input.approvalReference},
   {label:"Consentimento",value:input.consentReference??"Revisão de estorno"}]);
 }
 async function confirm(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!review||!writable||locked||inFlight.current||!password.trim())return;
  inFlight.current=true;setBusy(true);setFeedback(null);setPassword("");
  try{
   const response=await fetch("/api/billing/products/"+encodeURIComponent(productId)+"/atende-licenses",{method:"POST",credentials:"same-origin",cache:"no-store",
    signal:AbortSignal.timeout(30000),headers:{"Content-Type":"application/json"},body:JSON.stringify({...review.request,password})});
   if(!response.ok)throw Error("not_confirmed");const payload:unknown=await response.json();
   if(!payload||typeof payload!=="object"||!("result" in payload)||!payload.result||typeof payload.result!=="object")throw Error("not_confirmed");
   const r=payload.result as Record<string,unknown>,q=review.request;
   let message="";
   if(q.action==="publish_restoration_policy"){
    if(r.action!==q.input.action||r.policy_id!==q.input.policyId||r.version!==q.input.expectedVersion+1||r.enabled!==q.input.enabled)throw Error("not_confirmed");
    message="Política registrada. Autorização privada correspondente no receptor é obrigatória.";
   }else if(q.action==="retire_restoration"){
    if(r.decisionId!==q.input.decisionId||r.state!=="superseded")throw Error("not_confirmed");
    message="Decisão retirada antes do envio. Nova decisão exige nova prova da mesma fatura.";
   }else{
    if(typeof r.decisionId!=="string"||typeof r.state!=="string")throw Error("not_confirmed");
    if(r.state==="needs_attention"&&r.commandId===null)message="Evidência financeira ainda não confirmada; nenhum comando admitido. Estorno parcial, pendente ou chargeback exige revisão financeira sem alterar a licença.";
    else if(typeof r.commandId==="string"&&["pending","processing","unknown","delivered","blocked","superseded"].includes(r.state))message="Decisão registrada: "+(deliveryLabels[r.state]??r.state)+". Consulte a fila.";
    else throw Error("not_confirmed");
   }
   setFeedback({error:r.state==="needs_attention",message});setReview(null);setUncertain(false);setApproval("");setConsent("");await onRefresh();
  }catch{setUncertain(true);setFeedback({error:true,message:"Resultado não confirmado. Repita exatamente a mesma operação ou consulte a fila."});}
  finally{setBusy(false);inFlight.current=false;setPassword("");}
 }
 if(!view.capabilities.restorationEnabled&&!data?.decisions.length)return null;
 return <section className="panel" aria-labelledby="restore-title"><h2 id="restore-title">Reativação e revogação financeira</h2>
  <p>Reativação preserva a licença e o plano suspensos. Revogação exige estorno integral comprovado e revisão FM. Nenhuma destas operações emite pagamento ou reembolso.</p>
  {!writable?<p role="status">Operação indisponível: autorização FM e consulta completa obrigatórias.</p>:review?
  <><dl className={styles.details}>{review.details.map((d,i)=><div key={i}><dt>{d.label}</dt><dd>{d.value}</dd></div>)}</dl>
  <form className={styles.reviewForm} onSubmit={confirm}><label>Senha FM para transição financeira<input type="password" autoComplete="current-password" required maxLength={128} value={password} onChange={e=>setPassword(e.target.value)} disabled={locked||busy}/></label>
   <button type="submit" className="button" disabled={locked||busy||!password.trim()}>{uncertain?"Repetir mesma transição":"Confirmar transição financeira"}</button>
   {!uncertain?<button type="button" className="button" disabled={locked||busy} onClick={()=>{setReview(null);setPassword("");}}>Voltar</button>:null}</form></>:
  <form className={styles.reviewForm} onSubmit={policy}>
   <label>Tipo de transição financeira<select aria-label="Tipo de transição financeira" value={action} disabled={locked||busy} onChange={e=>{setAction(e.target.value as RestorationAction);setLicense("");setApproval("");setConsent("");setEnabled(false);setPolicyId("");}}><option value="REACTIVATE">Reativação</option><option value="REFUND_REVOKE">Revogação por reembolso</option></select></label>
   <label>Licença para transição financeira<select aria-label="Licença para transição financeira" value={license} required disabled={locked||busy} onChange={e=>{setLicense(e.target.value);setPolicyId("");setEnabled(false);setApproval("");setConsent("");}}><option value="">Selecione</option>{options.map(x=><option key={x.id} value={x.id}>{x.local_tenant_id} · {x.lifecycle_status} · revisão {x.last_revision}</option>)}</select></label>
   {b?<p>Fatura vinculada: {b.invoice_id??"indisponível"} · {b.amount_minor?moneyLabel(b.amount_minor,"BRL"):"valor indisponível"} · {b.invoice_status??"sem fatura"} / {b.payment_status??"sem pagamento"} · fim {dateLabel(b.invoice_period_end)}</p>:null}
   {!b?.policy_id?<label>Identificador da política financeira<input required value={policyId} onChange={e=>setPolicyId(e.target.value)} disabled={!eligible}/></label>:<p>Política {b.policy_id} · revisão {b.version} · {b.enabled?"autorizada":"desabilitada"}</p>}
   <label><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)} disabled={!eligible}/>Autorizar política financeira</label>
   <label>Referência de aprovação financeira<input required maxLength={255} value={approval} onChange={e=>setApproval(e.target.value)} disabled={!eligible}/></label>
   {action==="REACTIVATE"?<label>Consentimento para reativação<input maxLength={255} value={consent} onChange={e=>setConsent(e.target.value)} disabled={!eligible}/></label>:null}
   <button type="submit" className="button" disabled={!eligible||!approval.trim()||!(b?.policy_id??policyId).trim()}>Revisar política financeira</button>
   <button type="button" className="button" disabled={!canRequest||!approval.trim()||(action==="REACTIVATE"&&!consent.trim())} onClick={request}>Revisar evidência e {label(action).toLowerCase()}</button>
  </form>}
  {feedback?<p role={feedback.error?"alert":"status"}>{feedback.message}</p>:null}
  <h3>Histórico de decisões financeiras</h3>
  {data?.decisions.length?<ul className={styles.records}>{data.decisions.map(d=>{
   const c=view.commands.find(x=>x.id===d.command_id),canRetire=writable&&!review&&d.proof_state!=="superseded"&&(!c||(["pending","blocked"].includes(c.state)&&c.attempts===0&&!c.receipt));
   return <li key={d.id}><strong>{label(d.action)} · {c?deliveryLabels[c.state]??c.state:d.proof_state}</strong><p>Licença {d.license_id} · fatura {d.invoice_id} · {dateLabel(d.created_at)}</p>
    {canRetire?<button type="button" className="button" disabled={locked||busy||!approval.trim()} onClick={()=>open({action:"retire_restoration",input:{action:d.action,decisionId:d.id,licenseId:d.license_id,approvalReference:approval}},[{label:"Decisão",value:d.id},{label:"Fatura",value:d.invoice_id},{label:"Aprovação FM",value:approval}])}>Revisar retirada sem envio da transição</button>:null}
   </li>;
  })}</ul>:<p>Nenhuma decisão nesta consulta.</p>}
 </section>;
}
