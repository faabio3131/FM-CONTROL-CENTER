"use client";
import {useRef,useState,type FormEvent} from "react";
import type {AtendeSuspendPolicyInput,AtendeSuspendDueInput,AtendeSuspensionInput,AtendeRetireSuspensionInput} from "@/domain/billing/atende-native-suspension";
import {dateLabel,deliveryLabels,moneyLabel,type AtendeLicenseView} from "./license-view";
import styles from "./licenses.module.css";
type Action={action:"publish_suspend_policy";input:AtendeSuspendPolicyInput}|
 {action:"publish_suspend_due";input:AtendeSuspendDueInput}|{action:"request_suspension";input:AtendeSuspensionInput}|{action:"retire_suspension";input:AtendeRetireSuspensionInput};
export function SuspensionPanel({productId,view,canWrite,locked,onRefresh}:{
 productId:string;view:AtendeLicenseView;canWrite:boolean;locked:boolean;onRefresh:()=>Promise<void>;
}){
 const [license,setLicense]=useState(""),[invoice,setInvoice]=useState(""),[mode,setMode]=useState<"policy"|"due"|"request">("policy"),
 [policyId,setPolicyId]=useState(""),[calendarRevision,setCalendarRevision]=useState(""),[validFrom,setValidFrom]=useState(""),
 [validThrough,setValidThrough]=useState(""),[holidays,setHolidays]=useState(""),[enabled,setEnabled]=useState(false),
 [dueDate,setDueDate]=useState(""),[approval,setApproval]=useState(""),[operation,setOperation]=useState<Action|null>(null),
 [password,setPassword]=useState(""),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false),
 [retirementApproval,setRetirementApproval]=useState(""),
 [feedback,setFeedback]=useState<{error:boolean;message:string}|null>(null);
 const inFlight=useRef(false), data=view.suspension;
 const writable=!!(canWrite&&view.capabilities.suspensionEnabled&&data&&!data.truncated&&!view.options.truncated.invoices);
 const bindings=data?.bindings.filter(b=>b.lifecycle_status==="ACTIVE"&&!b.review_required)??[];
 const binding=bindings.find(b=>b.id===license);
 const invoices=view.options.invoices.filter(i=>!!binding&&i.subscriptionId===binding.subscription_id&&i.status==="pending"&&i.periodEnd&&binding.period_end&&i.periodEnd>binding.period_end);
 const chosen=invoices.find(i=>i.id===invoice),due=data?.due.find(d=>d.license_id===license&&d.invoice_id===invoice);
 const eligible=writable&&!locked&&!busy&&!!binding;
 function review(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!eligible||!binding||operation||!approval.trim())return;
  const policy=binding.policy_id??policyId;
  if(mode==="policy")setOperation({action:"publish_suspend_policy",input:{licenseId:binding.id,policyId:policy,expectedVersion:binding.version??0,
    enabled,approvalReference:approval,calendar:{authority:"fm_governed_business_calendar",revision:calendarRevision,timezone:"America/Sao_Paulo",
      validFrom,validThrough,holidays:holidays.split(/[\s,;]+/).filter(Boolean)}}});
  else if(mode==="due"&&chosen)setOperation({action:"publish_suspend_due",input:{licenseId:binding.id,invoiceId:chosen.id,
    expectedVersion:due?.version??0,dueDate,approvalReference:approval}});
  else if(mode==="request"&&chosen&&due&&binding.enabled&&binding.version&&view.capabilities.verificationEnabled){
    const existing=data?.decisions.find(d=>d.terms.licenseId===license&&d.terms.invoiceId===invoice&&d.proof_state!=="superseded");
    setOperation({action:"request_suspension",input:existing?.terms??{operationId:crypto.randomUUID(),licenseId:license,invoiceId:invoice,
      expectedRevision:binding.last_revision,policyId:policy,policyVersion:binding.version,approvalReference:approval}});
  }
  setPassword("");setFeedback(null);setUncertain(false);
 }
 async function submit(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!operation||!writable||locked||inFlight.current||!password.trim())return;
  inFlight.current=true;setBusy(true);setFeedback(null);setPassword("");
  try{
   const response=await fetch("/api/billing/products/"+encodeURIComponent(productId)+"/atende-licenses",{method:"POST",credentials:"same-origin",
    cache:"no-store",signal:AbortSignal.timeout(30000),headers:{"Content-Type":"application/json"},body:JSON.stringify({...operation,password})});
   if(!response.ok)throw Error("not_confirmed");const payload:unknown=await response.json();
   if(!payload||typeof payload!=="object"||!("result" in payload)||!payload.result||typeof payload.result!=="object")throw Error("not_confirmed");
   const r=payload.result as Record<string,unknown>;
   if(operation.action==="publish_suspend_policy"){
    if(r.policy_id!==operation.input.policyId||r.version!==operation.input.expectedVersion+1||r.enabled!==operation.input.enabled)throw Error("not_confirmed");
    setFeedback({error:false,message:"Política registrada. É necessária a autorização privada correspondente no receptor."});
   }else if(operation.action==="publish_suspend_due"){
    if(r.invoice_id!==operation.input.invoiceId||r.version!==operation.input.expectedVersion+1||r.due_date!==operation.input.dueDate)throw Error("not_confirmed");
    setFeedback({error:false,message:"Vencimento contratual registrado; nenhum pagamento foi alterado."});
   }else if(operation.action==="retire_suspension"){
    if(r.decisionId!==operation.input.decisionId||r.state!=="superseded")throw Error("not_confirmed");
    setFeedback({error:false,message:"Operação retirada antes da entrega. Uma nova suspensão exige prova atual e nova decisão."});setRetirementApproval("");
   }else{
    if(typeof r.decisionId!=="string"||typeof r.state!=="string")throw Error("not_confirmed");
    if(r.state==="needs_attention"&&r.commandId===null)setFeedback({error:true,message:"A evidência não autorizou a suspensão. Nenhuma entrega foi admitida."});
    else if(typeof r.commandId==="string"&&["pending","processing","unknown","delivered","blocked","superseded"].includes(r.state))
      setFeedback({error:false,message:"Decisão registrada: "+(deliveryLabels[r.state]??r.state)+". Consulte a fila e o recibo; o registro não confirma suspensão."});
    else throw Error("not_confirmed");
   }
   setUncertain(false);setOperation(null);setApproval("");await onRefresh();
  }catch{setUncertain(true);setFeedback({error:true,message:"Resultado não confirmado. Consulte os registros ou repita exatamente a mesma solicitação."});}
  finally{setBusy(false);setPassword("");inFlight.current=false;}
 }
 if(!view.capabilities.suspensionEnabled&&!data?.decisions.length)return null;
 return <section className="panel" aria-labelledby="suspend-title">
  <h2 id="suspend-title">Suspensão por inadimplência</h2>
  <p>Somente após a cobertura paga, o quinto dia corrido e três dias úteis completos, com calendário FM e leitura autenticada do PSP. Não cria cobrança nem cancela a assinatura.</p>
  {!writable?<p role="status">Operação indisponível: exige autorização FM, configuração explícita e consulta completa.</p>:!operation?
   <form className={styles.reviewForm} onSubmit={review}>
    <label>Licença<select aria-label="Licença" value={license} required disabled={locked||busy} onChange={e=>{setLicense(e.target.value);setInvoice("");setApproval("");setPolicyId("");setEnabled(false);}}>
     <option value="">Selecione</option>{bindings.map(b=><option key={b.id} value={b.id}>{b.local_tenant_id} · revisão {b.last_revision}</option>)}</select></label>
    {binding?<p>Fim da cobertura: {dateLabel(binding.period_end)} · política {binding.policy_id??"não publicada"} · calendário {binding.calendar_revision??"não registrado"}</p>:null}
    <label>Operação de suspensão<select aria-label="Operação de suspensão" value={mode} disabled={!eligible} onChange={e=>{setMode(e.target.value as typeof mode);setApproval("");}}>
     <option value="policy">Publicar política e calendário</option><option value="due">Registrar vencimento da fatura</option><option value="request">Verificar inadimplência e admitir suspensão</option></select></label>
    {mode==="policy"?<>
     {!binding?.policy_id?<label>Identificador da política<input value={policyId} required onChange={e=>setPolicyId(e.target.value)} maxLength={128} disabled={!eligible}/></label>:null}
     <label>Revisão do calendário aprovado<input value={calendarRevision} required maxLength={96} onChange={e=>setCalendarRevision(e.target.value)} disabled={!eligible}/></label>
     <label>Início da cobertura do calendário<input type="date" value={validFrom} required onChange={e=>setValidFrom(e.target.value)} disabled={!eligible}/></label>
     <label>Fim da cobertura do calendário<input type="date" value={validThrough} required onChange={e=>setValidThrough(e.target.value)} disabled={!eligible}/></label>
     <label>Feriados aprovados (AAAA-MM-DD, separados por vírgula)<textarea value={holidays} maxLength={4800} onChange={e=>setHolidays(e.target.value)} disabled={!eligible}/></label>
     <label className={styles.check}><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)} disabled={!eligible}/>Autorizar política de suspensão nativa</label>
    </>:<>
     <label>Fatura pendente<select aria-label="Fatura pendente" required value={invoice} disabled={!eligible} onChange={e=>{setInvoice(e.target.value);setDueDate("");}}>
      <option value="">Selecione</option>{invoices.map(i=><option key={i.id} value={i.id}>{i.id} · {moneyLabel(i.amountMinor,i.currency)}</option>)}</select></label>
     {due?<p>Vencimento registrado: {due.due_date} · revisão {due.version}</p>:null}
     {mode==="due"?<label>Vencimento civil contratual (Brasil)<input type="date" required value={dueDate} onChange={e=>setDueDate(e.target.value)} disabled={!eligible||!chosen}/></label>:
      <p>O servidor consultará o pagamento, verificará a política vigente e bloqueará a operação se faltar evidência.</p>}
    </>}
    <label>Referência de aprovação FM<input value={approval} required maxLength={255} onChange={e=>setApproval(e.target.value)} disabled={!eligible}/></label>
    <button type="submit" className="button" disabled={!eligible||(mode==="due"&&!chosen)||(mode==="request"&&(!chosen||!due||!binding?.enabled||!view.capabilities.verificationEnabled))}>Revisar suspensão</button>
   </form>:<>
    <dl className={styles.details}><div><dt>Licença</dt><dd>{operation.input.licenseId}</dd></div>
     <div><dt>Aprovação</dt><dd>{operation.input.approvalReference}</dd></div>
     {operation.action==="publish_suspend_policy"?<><div><dt>Política</dt><dd>{operation.input.policyId} · versão {operation.input.expectedVersion+1} · {operation.input.enabled?"habilitada":"desabilitada"}</dd></div>
      <div><dt>Calendário</dt><dd>{operation.input.calendar.revision} · {operation.input.calendar.validFrom} a {operation.input.calendar.validThrough}</dd></div>
      <div><dt>Feriados</dt><dd>{operation.input.calendar.holidays.join(", ")||"Nenhum informado na revisão"}</dd></div></>:
     operation.action==="retire_suspension"?<div><dt>Decisão a retirar (sem envio)</dt><dd>{operation.input.decisionId}</dd></div>:<><div><dt>Fatura</dt><dd>{operation.input.invoiceId}</dd></div>{operation.action==="publish_suspend_due"?<div><dt>Vencimento</dt><dd>{operation.input.dueDate}</dd></div>:
       <div><dt>Operação</dt><dd>{operation.input.operationId} · política {operation.input.policyId} v{operation.input.policyVersion}</dd></div>}</>}
    </dl>
    <form className={styles.reviewForm} onSubmit={submit}><label>Senha FM para suspensão<input type="password" autoComplete="current-password" required maxLength={128} value={password} disabled={locked||busy} onChange={e=>setPassword(e.target.value)}/></label>
     <button type="submit" className="button" disabled={locked||busy||!password.trim()}>{uncertain?"Repetir mesma solicitação":"Confirmar operação de suspensão"}</button>
     {!uncertain?<button type="button" className="button" disabled={locked||busy} onClick={()=>{setOperation(null);setPassword("");}}>Voltar</button>:null}</form>
   </>}
  {feedback?<p role={feedback.error?"alert":"status"}>{feedback.message}</p>:null}
  <h3>Decisões de suspensão</h3>{writable&&!operation&&data?.decisions.some(d=>d.proof_state!=="superseded")?<label>Referência de aprovação para retirada sem envio<input value={retirementApproval} maxLength={255} onChange={e=>setRetirementApproval(e.target.value)} disabled={locked||busy}/></label>:null}{data?.decisions.length?<ul className={styles.records}>{data.decisions.map(d=>{const c=view.commands.find(x=>x.id===d.command_id);
    return <li key={d.id}><strong>{c?deliveryLabels[c.state]??c.state:d.proof_state}</strong><p>Fatura {d.terms.invoiceId} · licença {d.terms.licenseId} · prova {d.proof_outcome??"não confirmada"}.</p>{writable&&!operation&&!view.truncated.commands&&d.proof_state!=="superseded"&&((!c&&d.proof_state==="needs_attention")||(c&&["pending","blocked"].includes(c.state)&&c.attempts===0&&!c.receipt))?<button type="button" className="button" disabled={locked||busy||!retirementApproval.trim()} onClick={()=>{setOperation({action:"retire_suspension",input:{decisionId:d.id,licenseId:d.terms.licenseId,approvalReference:retirementApproval}});setPassword("");setUncertain(false);setFeedback(null);}}>Revisar retirada sem envio</button>:null}</li>;})}</ul>:<p>Nenhuma decisão de suspensão nesta consulta.</p>}
 </section>;
}
