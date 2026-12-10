"use client";
import {useRef,useState,type FormEvent} from "react";
import type {AtendeCancellationInput,AtendeCancellationPolicyInput} from "@/domain/billing/atende-native-lifecycle";
import {dateLabel,utcInput,deliveryLabels,type AtendeLicenseView} from "./license-view";
import styles from "./licenses.module.css";

type Operation = {action:"publish_cancellation_policy";input:AtendeCancellationPolicyInput}|
  {action:"schedule_cancellation";input:AtendeCancellationInput};
export function CancellationPanel({productId,view,canWrite,locked,onRefresh}:{
  productId:string;view:AtendeLicenseView;canWrite:boolean;locked:boolean;onRefresh:()=>Promise<void>;
}){
  const [license,setLicense]=useState(""),[policyId,setPolicyId]=useState(""),[approval,setApproval]=useState(""),
    [consent,setConsent]=useState(""),[effective,setEffective]=useState(""),[enabled,setEnabled]=useState(false),
    [mode,setMode]=useState<"policy"|"schedule">("policy"),[operation,setOperation]=useState<Operation|null>(null),
    [password,setPassword]=useState(""),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false),
    [feedback,setFeedback]=useState<{error:boolean;message:string}|null>(null);
  const inFlight=useRef(false);
  const candidates=view.lifecycle.bindings.filter(b=>b.lifecycle_status==="ACTIVE"&&!b.review_required&&b.last_revision>0);
  const binding=candidates.find(b=>b.id===license);
  const writable=canWrite&&view.capabilities.cancellationEnabled&&!view.lifecycle.truncated;
  const ref=(v:string)=>/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(v);
  function review(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(!writable||locked||busy||operation||!binding||!ref(approval))return;
    const id=binding.policy_id??policyId;
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id))return;
    if(mode==="policy")setOperation({action:"publish_cancellation_policy",input:{licenseId:binding.id,policyId:id,
      expectedVersion:binding.version??0,enabled,approvalReference:approval}});
    else {
      const at=utcInput(effective);
      if(!at||!binding.period_end||at<binding.period_end||!binding.enabled||!binding.version||!ref(consent))return;
      setOperation({action:"schedule_cancellation",input:{operationId:crypto.randomUUID(),licenseId:binding.id,
        expectedRevision:binding.last_revision,effectiveAt:at,policyId:id,policyVersion:binding.version,
        approvalReference:approval,consentReference:consent}});
    }
    setPassword("");setFeedback(null);setUncertain(false);
  }
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!operation||!writable||locked||inFlight.current||!password.trim())return;
    inFlight.current=true;setBusy(true);setPassword("");setFeedback(null);
    try{
      const response=await fetch("/api/billing/products/"+encodeURIComponent(productId)+"/atende-licenses",{
        method:"POST",credentials:"same-origin",cache:"no-store",signal:AbortSignal.timeout(30000),
        headers:{"Content-Type":"application/json"},body:JSON.stringify({...operation,password})});
      if(!response.ok)throw Error("not_confirmed");
      const payload:unknown=await response.json();
      if(!payload||typeof payload!=="object"||!("result" in payload)||!payload.result||typeof payload.result!=="object")throw Error("not_confirmed");
      const r=payload.result as Record<string,unknown>;
      if(operation.action==="publish_cancellation_policy"){
        if(r.policy_id!==operation.input.policyId||r.version!==operation.input.expectedVersion+1||
          r.enabled!==operation.input.enabled||r.approval_reference!==operation.input.approvalReference)throw Error("not_confirmed");
        setFeedback({error:false,message:"Revisão da política registrada. A autorização privada do receptor continua necessária."});
      }else{
        if(typeof r.decisionId!=="string"||typeof r.commandId!=="string")throw Error("not_confirmed");
        setFeedback({error:false,message:"Cancelamento agendado: "+r.commandId+". A aplicação ainda depende do recibo autenticado."});
      }
      setOperation(null);setUncertain(false);setApproval("");setConsent("");setEffective("");await onRefresh();
    }catch{
      setUncertain(true);setFeedback({error:true,message:"Resultado não confirmado. Consulte o histórico ou repita exatamente a mesma solicitação."});
    }finally{setPassword("");setBusy(false);inFlight.current=false;}
  }
  return <section className="panel" aria-labelledby="cancellation-title">
    <h2 id="cancellation-title">Cancelamento contratual governado</h2>
    <p>Não existe política padrão habilitada. A vigência paga é preservada; o registro da decisão não confirma entrega nem reembolso.</p>
    {!writable?<p role="status">Operação indisponível: requer autorização FM, configuração explícita e consulta completa.</p>:!operation?<form className={styles.reviewForm} onSubmit={review}>
      <label>Licença para cancelamento<select value={license} required disabled={locked||busy} onChange={e=>{setLicense(e.target.value);setPolicyId("");setEnabled(false);setApproval("");setConsent("");setEffective("");}}>
        <option value="">Selecione</option>{candidates.map(b=><option key={b.id} value={b.id}>{b.local_tenant_id} · revisão {b.last_revision}</option>)}</select></label>
      {binding?<p>Fim da cobertura: {dateLabel(binding.period_end)}. Política: {binding.policy_id??"não publicada"} {binding.version!==null?"· versão "+binding.version:""} {binding.enabled?"· habilitada":"· desabilitada"}.</p>:null}
      <label>Operação contratual<select value={mode} onChange={e=>{setMode(e.target.value==="policy"?"policy":"schedule");setApproval("");}} disabled={locked||busy||!binding}>
        <option value="policy">Publicar revisão da política</option><option value="schedule">Agendar cancelamento</option></select></label>
      {mode==="policy"?<>
        {!binding?.policy_id?<label>Identificador da política<input value={policyId} onChange={e=>setPolicyId(e.target.value)} required maxLength={128} disabled={locked||busy||!binding}/></label>:null}
        <label className={styles.check}><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)} disabled={locked||busy||!binding}/>Autorizar cancelamento somente após o fim da cobertura paga</label>
        <p>Desmarcado publica uma revisão desabilitada. O receptor deve ter política privada compatível.</p>
      </>:<>
        <label>Data efetiva de cancelamento (UTC)<input type="datetime-local" step="1" value={effective} onChange={e=>setEffective(e.target.value)} required disabled={locked||busy||!binding?.enabled}/></label>
        <label>Referência do consentimento do cliente<input value={consent} onChange={e=>setConsent(e.target.value)} required maxLength={255} disabled={locked||busy||!binding?.enabled}/></label>
      </>}
      <label>Referência da aprovação FM<input value={approval} onChange={e=>setApproval(e.target.value)} required maxLength={255} disabled={locked||busy||!binding}/></label>
      <button className="button" type="submit" disabled={locked||busy||!binding||(mode==="schedule"&&!binding.enabled)}>Revisar operação contratual</button>
    </form>:<>
      <dl className={styles.details}>
        <div><dt>Licença</dt><dd>{operation.input.licenseId}</dd></div>
        <div><dt>Política</dt><dd>{operation.input.policyId} · versão {operation.action==="publish_cancellation_policy"?operation.input.expectedVersion+1:operation.input.policyVersion}</dd></div>
        <div><dt>Aprovação</dt><dd>{operation.input.approvalReference}</dd></div>
        {operation.action==="schedule_cancellation"?<><div><dt>Vigência efetiva</dt><dd>{dateLabel(operation.input.effectiveAt)}</dd></div>
          <div><dt>Consentimento</dt><dd>{operation.input.consentReference}</dd></div>
          <div><dt>Operação</dt><dd>{operation.input.operationId}</dd></div></>:<div><dt>Autorização</dt><dd>{operation.input.enabled?"Somente após cobertura paga":"Desabilitada"}</dd></div>}
      </dl>
      <form className={styles.reviewForm} onSubmit={submit}>
        <label>Senha FM para cancelamento<input type="password" autoComplete="current-password" maxLength={128} required value={password} onChange={e=>setPassword(e.target.value)} disabled={locked||busy}/></label>
        <button className="button" type="submit" disabled={locked||busy||!password.trim()}>{uncertain?"Repetir mesma operação contratual":"Confirmar operação contratual"}</button>
        {!uncertain?<button type="button" className="button" disabled={locked||busy} onClick={()=>{setOperation(null);setPassword("");}}>Voltar</button>:null}
      </form>
    </>}
    <div aria-live="polite">{feedback?<p role={feedback.error?"alert":"status"}>{feedback.message}</p>:null}</div>
    <h3>Decisões de cancelamento</h3>
    {view.lifecycle.cancellations.length?<ul className={styles.records}>{view.lifecycle.cancellations.map(c=>{
      const command=view.commands.find(o=>o.id===c.command_id);
      return <li key={c.id}><strong>{command?deliveryLabels[command.state]??"Estado indisponível":"Consulte a fila completa"}</strong>
        <p>Licença {c.license_id} · efetivo a partir de {dateLabel(c.terms.effectiveAt)}.</p>
        <p>Política {c.terms.policyId} · versão {c.terms.policyVersion}. Decisão {c.id}.</p>
        <p>Consentimento {c.terms.consentReference} · aprovação {c.terms.approvalReference}.</p></li>;
    })}</ul>:<p>Nenhuma decisão de cancelamento nesta consulta.</p>}
  </section>;
}
