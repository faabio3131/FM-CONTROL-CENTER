"use client";
import {useRef,useState,type FormEvent} from "react";
import type {AtendeMigrationInput,AtendeMigrationPolicyInput,AtendeMigrationReplaceInput,AtendeMigrationRetireInput} from "@/domain/billing/atende-native-migration";
import {dateLabel,deliveryLabels,moneyLabel,utcInput,type AtendeLicenseView} from "./license-view";
import styles from "./licenses.module.css";

type Action={action:"publish_migration_policy";input:AtendeMigrationPolicyInput}|
 {action:"prepare_migration";input:AtendeMigrationInput}|{action:"replace_migration";input:AtendeMigrationReplaceInput}|
 {action:"retire_migration";input:AtendeMigrationRetireInput}|{action:"verify_migration";decisionId:string};
type Review={request:Action;details:{label:string;value:string}[]};
export function MigrationPanel({productId,view,canWrite,locked,onRefresh}:{
 productId:string;view:AtendeLicenseView;canWrite:boolean;locked:boolean;onRefresh:()=>Promise<void>;
}){
 const [license,setLicense]=useState(""),[target,setTarget]=useState(""),[mode,setMode]=useState<"policy"|"prepare">("policy"),
 [policyId,setPolicyId]=useState(""),[enabled,setEnabled]=useState(false),[periodEnd,setPeriodEnd]=useState(""),
 [approval,setApproval]=useState(""),[consent,setConsent]=useState(""),[review,setReview]=useState<Review|null>(null),
 [password,setPassword]=useState(""),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false),
 [feedback,setFeedback]=useState<{error:boolean;message:string}|null>(null);
 const inFlight=useRef(false),data=view.migration;
 const writable=!!(canWrite&&view.capabilities.migrationEnabled&&data&&!data.truncated&&!view.truncated.mappings&&!view.truncated.commands&&!view.options.truncated.plans);
 const available=data?.bindings.filter(b=>b.lifecycle_status==="ACTIVE"&&!b.review_required)??[],binding=available.find(b=>b.id===license);
 const current=view.mappings.find(m=>m.id===binding?.mapping_id);
 const offers=view.mappings.filter(m=>m.id!==binding?.mapping_id&&m.local_plan_code!==current?.local_plan_code&&view.options.plans.some(p=>p.planCode===m.plan_code&&p.status==="active"&&p.amountMinor===m.amount_minor));
 const chosen=offers.find(m=>m.id===(mode==="policy"?target:binding?.target_mapping_id));
 const activeDecisions=data?.decisions.filter(d=>d.license_id===license&&d.proof_state!=="superseded"&&!view.commands.some(c=>c.id===d.command_id&&c.state==="delivered"&&!c.review_required))??[];
 const retired=data?.decisions.find(d=>d.license_id===license&&d.proof_state==="superseded"&&d.input.expectedRevision===binding?.last_revision&&
   !data.decisions.some(n=>n.invoice_id===d.invoice_id&&n.proof_state!=="superseded"));
 const eligible=writable&&!locked&&!busy&&!!binding&&!!current;
 const open=(request:Action,details:Review["details"])=>{setReview({request,details});setPassword("");setFeedback(null);setUncertain(false);};
 function preview(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!eligible||!binding||!chosen||review||!approval.trim())return;
  const policy=binding.policy_id??policyId;
  const details=[{label:"Licença",value:binding.id},{label:"Plano atual",value:current!.plan_code},{label:"Plano de destino",value:chosen.plan_code},
    {label:"Preço integral do destino",value:moneyLabel(chosen.amount_minor,chosen.currency)},{label:"Referência FM",value:approval}];
  if(mode==="policy")open({action:"publish_migration_policy",input:{licenseId:binding.id,policyId:policy,expectedVersion:binding.version??0,
    targetMappingId:chosen.id,enabled,approvalReference:approval}},[...details,{label:"Autorização",value:enabled?"Habilitada":"Desabilitada"}]);
  else if(binding.enabled&&binding.version&&binding.source_mapping_id===binding.mapping_id&&!activeDecisions.length&&!retired&&consent.trim()&&binding.period_end){
    const end=utcInput(periodEnd);
    if(!end||end<=binding.period_end){setFeedback({error:true,message:"O fim da nova vigência deve suceder o ciclo atual."});return;}
    open({action:"prepare_migration",input:{operationId:crypto.randomUUID(),licenseId:binding.id,expectedRevision:binding.last_revision,
      targetMappingId:chosen.id,periodEnd:end,policyId:policy,policyVersion:binding.version,approvalReference:approval,consentReference:consent}},
      [...details,{label:"Início do próximo ciclo",value:dateLabel(binding.period_end)},{label:"Fim da vigência",value:dateLabel(end)},
        {label:"Consentimento",value:consent}]);
  }
 }
 async function confirm(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!review||!writable||locked||inFlight.current||!password.trim())return;
  inFlight.current=true;setBusy(true);setFeedback(null);setPassword("");
  try{
   const response=await fetch("/api/billing/products/"+encodeURIComponent(productId)+"/atende-licenses",{method:"POST",credentials:"same-origin",
    cache:"no-store",signal:AbortSignal.timeout(30000),headers:{"Content-Type":"application/json"},body:JSON.stringify({...review.request,password})});
   if(!response.ok)throw Error("not_confirmed");const payload:unknown=await response.json();
   if(!payload||typeof payload!=="object"||!("result" in payload)||!payload.result||typeof payload.result!=="object")throw Error("not_confirmed");
   const r=payload.result as Record<string,unknown>,request=review.request;
   let message="";
   if(request.action==="publish_migration_policy"){
    if(r.policy_id!==request.input.policyId||r.version!==request.input.expectedVersion+1||r.target_mapping_id!==request.input.targetMappingId||r.enabled!==request.input.enabled)throw Error("not_confirmed");
    message="Política registrada. O receptor deve ter autorização privada correspondente.";
   }else if(request.action==="prepare_migration"||request.action==="replace_migration"){
    if(typeof r.decisionId!=="string"||typeof r.invoiceId!=="string"||typeof r.state!=="string")throw Error("not_confirmed");
    if(request.action==="replace_migration"&&r.invoiceId!==data?.decisions.find(d=>d.id===request.input.priorDecisionId)?.invoice_id)throw Error("not_confirmed");
    message=request.action==="replace_migration"?"Nova decisão registrada na mesma fatura. Verifique a liquidação.":"Fatura do próximo ciclo preparada. O plano atual não foi alterado.";
   }else if(request.action==="retire_migration"){
    if(r.decisionId!==request.input.decisionId||r.state!=="superseded")throw Error("not_confirmed");
    message="Decisão retirada sem envio. A fatura original permanece reservada.";
   }else{
    if(r.decisionId!==request.decisionId||typeof r.state!=="string")throw Error("not_confirmed");
    if(r.state==="needs_attention"){message="Liquidação não autorizada; nenhuma entrega foi admitida.";}
    else if(typeof r.commandId==="string"&&["pending","processing","unknown","delivered","blocked","superseded"].includes(r.state))
      message="Decisão registrada: "+(deliveryLabels[r.state]??r.state)+". Consulte a fila e o recibo.";
    else throw Error("not_confirmed");
   }
   setFeedback({error:r.state==="needs_attention",message});setReview(null);setUncertain(false);setApproval("");setConsent("");await onRefresh();
  }catch{setUncertain(true);setFeedback({error:true,message:"Resultado não confirmado. Consulte os registros ou repita exatamente a mesma solicitação."});}
  finally{setBusy(false);inFlight.current=false;setPassword("");}
 }
 if(!view.capabilities.migrationEnabled&&!data?.decisions.length)return null;
 return <section className="panel" aria-labelledby="migrate-title">
  <h2 id="migrate-title">Migração governada de plano</h2>
  <p>Troca no próximo ciclo pago, com preço integral da oferta aprovada. Não altera a licença atual antes da liquidação verificada e do recibo.</p>
  {!writable?<p role="status">Operação indisponível: exige autorização FM e consulta completa.</p>:!review?
   <form className={styles.reviewForm} onSubmit={preview}>
    <label>Licença para migração<select aria-label="Licença para migração" value={license} required disabled={locked||busy} onChange={e=>{setLicense(e.target.value);setTarget("");setApproval("");setConsent("");setEnabled(false);setPolicyId("");}}><option value="">Selecione</option>{available.map(b=><option key={b.id} value={b.id}>{b.local_tenant_id} · revisão {b.last_revision}</option>)}</select></label>
    {binding&&current?<p>Plano atual: {current.plan_code} · fim da cobertura {dateLabel(binding.period_end)}</p>:null}
    <label>Operação de migração<select aria-label="Operação de migração" value={mode} disabled={!eligible} onChange={e=>{setMode(e.target.value as typeof mode);setApproval("");}}><option value="policy">Publicar política de destino</option><option value="prepare">Preparar fatura do próximo ciclo</option></select></label>
    {mode==="policy"?<>
      <label>Oferta de destino<select aria-label="Oferta de destino" required value={target} disabled={!eligible} onChange={e=>setTarget(e.target.value)}><option value="">Selecione</option>{offers.map(m=><option key={m.id} value={m.id}>{m.plan_code} · {moneyLabel(m.amount_minor,m.currency)}</option>)}</select></label>
      {!binding?.policy_id?<label>Identificador da política de migração<input value={policyId} required onChange={e=>setPolicyId(e.target.value)} disabled={!eligible}/></label>:null}
      <label className={styles.check}><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)} disabled={!eligible}/>Autorizar oferta de destino</label>
    </>:<>
      <p>Destino autorizado: {chosen?chosen.plan_code+" · "+moneyLabel(chosen.amount_minor,chosen.currency):"não disponível"}</p>
      <label>Fim da nova vigência (UTC)<input type="datetime-local" required value={periodEnd} onChange={e=>setPeriodEnd(e.target.value)} disabled={!eligible}/></label>
      <label>Consentimento do cliente<input required maxLength={255} value={consent} onChange={e=>setConsent(e.target.value)} disabled={!eligible}/></label>
    </>}
    <label>Referência de aprovação da migração<input required maxLength={255} value={approval} onChange={e=>setApproval(e.target.value)} disabled={!eligible}/></label>
    <button type="submit" className="button" disabled={!eligible||!chosen||(mode==="prepare"&&(!binding?.enabled||activeDecisions.length>0||!!retired||binding.source_mapping_id!==binding.mapping_id))}>Revisar migração</button>
   </form>:<>
    <dl className={styles.details}>{review.details.map(d=><div key={d.label}><dt>{d.label}</dt><dd>{d.value}</dd></div>)}</dl>
    <form className={styles.reviewForm} onSubmit={confirm}><label>Senha FM para migração<input type="password" autoComplete="current-password" required maxLength={128} value={password} disabled={locked||busy} onChange={e=>setPassword(e.target.value)}/></label>
      <button type="submit" className="button" disabled={locked||busy||!password.trim()}>{uncertain?"Repetir mesma migração":"Confirmar operação de migração"}</button>
      {!uncertain?<button type="button" className="button" disabled={locked||busy} onClick={()=>{setReview(null);setPassword("");}}>Voltar</button>:null}</form>
   </>}
  {feedback?<p role={feedback.error?"alert":"status"}>{feedback.message}</p>:null}
  <h3>Decisões e faturas de migração</h3>
  {data?.decisions.length?<ul className={styles.records}>{data.decisions.map(d=>{
   const c=view.commands.find(c=>c.id===d.command_id),b=available.find(b=>b.id===d.license_id);
   const details=[{label:"Decisão",value:d.id},{label:"Fatura original",value:d.invoice_id},{label:"Destino",value:d.target_plan},{label:"Valor",value:moneyLabel(d.amount_minor,"BRL")},{label:"Vigência",value:dateLabel(d.period_start)+" a "+dateLabel(d.period_end)}];
   const canVerify=writable&&!review&&view.capabilities.verificationEnabled&&!c&&d.proof_state!=="superseded"&&d.invoice_status==="paid"&&d.payment_status==="received"&&Date.parse(d.period_start)<=view.observedAt&&Date.parse(d.period_end)>view.observedAt;
   const canRetire=writable&&!review&&d.proof_state!=="superseded"&&(!c||(["pending","blocked"].includes(c.state)&&c.attempts===0&&!c.receipt));
   const canReplace=writable&&!review&&b?.enabled&&b.version&&b.policy_id&&b.source_mapping_id===b.mapping_id&&b.target_mapping_id===d.input.targetMappingId&&b.last_revision===d.input.expectedRevision&&
     d.proof_state==="superseded"&&!data.decisions.some(n=>n.invoice_id===d.invoice_id&&n.proof_state!=="superseded");
   return <li key={d.id}><strong>{d.target_plan} · {c?deliveryLabels[c.state]??c.state:d.proof_state}</strong>
     <p>Fatura {d.invoice_id} · {moneyLabel(d.amount_minor,"BRL")} · {d.invoice_status} / {d.payment_status??"sem pagamento vinculado"} · início {dateLabel(d.period_start)}</p>
     {canVerify?<button type="button" className="button" disabled={locked||busy} onClick={()=>open({action:"verify_migration",decisionId:d.id},details)}>Revisar liquidação da migração</button>:null}
     {canRetire?<button type="button" className="button" disabled={locked||busy||!approval.trim()} onClick={()=>open({action:"retire_migration",input:{decisionId:d.id,licenseId:d.license_id,approvalReference:approval}},[...details,{label:"Aprovação FM",value:approval}])}>Revisar retirada sem envio da migração</button>:null}
     {canReplace?<button type="button" className="button" disabled={locked||busy||!approval.trim()||!consent.trim()} onClick={()=>open({action:"replace_migration",input:{priorDecisionId:d.id,input:{...d.input,operationId:crypto.randomUUID(),policyId:b!.policy_id!,policyVersion:b!.version!,approvalReference:approval,consentReference:consent}}},[...details,{label:"Aprovação FM",value:approval},{label:"Consentimento",value:consent}])}>Revisar nova decisão na mesma fatura</button>:null}
    </li>;
  })}</ul>:<p>Nenhuma migração registrada nesta consulta.</p>}
 </section>;
}
