"use client";
import {useRef,useState,type FormEvent} from "react";
import type {LifecycleJobInput,LifecycleJobOperation,LifecycleJobCancel} from "@/domain/billing/atende-native-lifecycle-job";
import {dateLabel,utcInput,type AtendeLicenseView} from "./license-view";
import styles from "./licenses.module.css";
type Candidate={key:string;licenseId:string;label:string;operation:(approval:string,consent:string)=>LifecycleJobOperation;consent:boolean};
type Review={action:"schedule_lifecycle_job";input:LifecycleJobInput;label:string}|{action:"cancel_lifecycle_job"|"disable_lifecycle_recovery";input:LifecycleJobCancel;label:string};
const labels:Record<string,string>={pending:"Agendado",processing:"Em processamento",admitted:"Comando admitido (não confirma entrega)",needs_attention:"Revisão necessária",cancelled:"Cancelado",RENEW_PROOF:"Renovação",MIGRATION_PROOF:"Migração",SUSPEND:"Suspensão",REACTIVATE:"Reativação",REFUND_REVOKE:"Revogação por reembolso"};
export function LifecycleJobsPanel({productId,view,canWrite,locked,onRefresh}:{productId:string;view:AtendeLicenseView;canWrite:boolean;locked:boolean;onRefresh:()=>Promise<void>}){
 const [selected,setSelected]=useState(""),[start,setStart]=useState(""),[end,setEnd]=useState(""),[approval,setApproval]=useState(""),[consent,setConsent]=useState(""),
 [review,setReview]=useState<Review|null>(null),[password,setPassword]=useState(""),[busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false),[message,setMessage]=useState("");
 const [recoverExpired,setRecoverExpired]=useState(false);
 const flight=useRef(false),jobs=view.jobs;
 const writable=!!(jobs&&!jobs.truncated&&view.capabilities.jobsEnabled&&canWrite&&!view.truncated.commands&&!view.truncated.decisions);
 const candidates:Candidate[]=[];
 if(view.capabilities.verificationEnabled){
  for(const d of view.decisions)if(d.terms.lifecycleOperation==="RENEW"&&["prepared","needs_attention"].includes(d.proof_state)&&!view.commands.some(c=>c.decision_id===d.id))
   candidates.push({key:"renew:"+d.id,licenseId:d.license_id,label:"Renovação · "+d.invoice_id,operation:()=>({kind:"RENEW_PROOF",decisionId:d.id}),consent:false});
  if(view.capabilities.migrationEnabled&&!view.migration?.truncated)for(const d of view.migration?.decisions??[])if(["prepared","needs_attention"].includes(d.proof_state)&&!view.commands.some(c=>c.decision_id===d.id))
   candidates.push({key:"migration:"+d.id,licenseId:d.license_id,label:"Migração · "+d.invoice_id,operation:()=>({kind:"MIGRATION_PROOF",decisionId:d.id}),consent:false});
  if(view.capabilities.suspensionEnabled&&!view.suspension?.truncated)for(const b of view.suspension?.bindings??[])if(b.enabled&&b.policy_id&&b.version&&b.lifecycle_status==="ACTIVE"&&!b.review_required)for(const d of view.suspension?.due??[])if(d.license_id===b.id){
   const existing=view.suspension?.decisions.find(x=>x.terms.licenseId===b.id&&x.terms.invoiceId===d.invoice_id&&x.terms.expectedRevision===b.last_revision&&x.proof_state!=="superseded");
   if(existing&&(existing.proof_state!=="needs_attention"||view.commands.some(c=>c.decision_id===existing.id)))continue;
   candidates.push({key:"suspend:"+d.invoice_id,licenseId:b.id,label:"Suspensão · "+d.invoice_id,consent:false,operation:a=>({kind:"SUSPEND",input:existing?.terms??{operationId:crypto.randomUUID(),licenseId:b.id,invoiceId:d.invoice_id,expectedRevision:b.last_revision,policyId:b.policy_id!,policyVersion:b.version!,approvalReference:a}})});
  }
  if(view.capabilities.restorationEnabled&&!view.restoration?.truncated)for(const b of view.restoration?.bindings??[])if(b.enabled&&b.policy_id&&b.version&&b.invoice_id&&!b.review_required&&(b.action==="REACTIVATE"?b.lifecycle_status==="PAST_DUE":b.lifecycle_status==="ACTIVE")){
   const existing=view.restoration?.decisions.find(d=>d.license_id===b.id&&d.action===b.action&&d.input.expectedRevision===b.last_revision&&d.proof_state!=="superseded");
   if(existing&&(existing.proof_state!=="needs_attention"||view.commands.some(c=>c.decision_id===existing.id)))continue;
   candidates.push({key:b.action+":"+b.id,licenseId:b.id,label:labels[b.action]+" · "+b.invoice_id,consent:b.action==="REACTIVATE"&&!existing,operation:(a,c)=>({kind:"RESTORATION",input:existing?.input??{action:b.action,operationId:crypto.randomUUID(),licenseId:b.id,invoiceId:b.invoice_id!,expectedRevision:b.last_revision,policyId:b.policy_id!,policyVersion:b.version!,approvalReference:a,consentReference:b.action==="REACTIVATE"?c:null}})});
  }
 }
 const candidate=candidates.find(c=>c.key===selected),active=jobs?.items.some(j=>j.license_id===candidate?.licenseId&&["pending","processing"].includes(j.state));
 const refOk=(x:string)=>/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,255}$/.test(x);
 function open(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!writable||locked||busy||!candidate||active||!refOk(approval)||candidate.consent&&!refOk(consent))return;
  const runAt=utcInput(start),expiresAt=utcInput(end);
  if(!runAt||!expiresAt||runAt>=expiresAt||Date.parse(expiresAt)<=view.observedAt||Date.parse(expiresAt)-view.observedAt>90*86400000){setMessage("Informe uma janela UTC válida de até 90 dias.");return;}
  setMessage("");setUncertain(false);setPassword("");setReview({action:"schedule_lifecycle_job",label:candidate.label,input:{operationId:crypto.randomUUID(),licenseId:candidate.licenseId,runAt,expiresAt,approvalReference:approval,operation:candidate.operation(approval,consent),...(recoverExpired&&view.capabilities.recoveryEnabled?{recoverExpired:true}:{})}});
 }
 async function confirm(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(!review||!writable||locked||flight.current||!password.trim())return;
  flight.current=true;setBusy(true);setPassword("");setMessage("");
  try{
   const response=await fetch("/api/billing/products/"+encodeURIComponent(productId)+"/atende-licenses",{method:"POST",credentials:"same-origin",cache:"no-store",signal:AbortSignal.timeout(30000),headers:{"Content-Type":"application/json"},body:JSON.stringify({action:review.action,input:review.input,password})});
   if(!response.ok)throw Error("not_confirmed");
   const result=(await response.json()).result;
   const id=review.action==="schedule_lifecycle_job"?review.input.operationId:review.input.jobId;
   if(!result||result.jobId!==id||!["pending","processing","admitted","needs_attention","cancelled"].includes(result.state)||review.action==="cancel_lifecycle_job"&&result.state!=="cancelled"||review.action==="disable_lifecycle_recovery"&&result.recoveryDisabled!==true)throw Error("not_confirmed");
   setMessage(review.action==="disable_lifecycle_recovery"?"Recuperação automática desabilitada; histórico preservado.":"Agendamento registrado: "+labels[result.state]+".");setReview(null);setUncertain(false);setApproval("");setConsent("");await onRefresh();
  }catch{setUncertain(true);setMessage("Resultado não confirmado. Repita exatamente o mesmo agendamento.");}
  finally{flight.current=false;setBusy(false);setPassword("");}
 }
 if(!view.capabilities.jobsEnabled&&!jobs?.items.length)return null;
 return <section className="panel" aria-labelledby="jobs-title"><h2 id="jobs-title">Agendamentos comerciais</h2>
 <p>Verifica a fatura e a política autorizadas na janela aprovada. Não cria cobranças, não emite reembolso e não confirma entrega sem recibo.</p>
 {!writable?<p role="status">Agendamentos indisponíveis: consulta completa e autorização FM necessárias.</p>:review?
 <><dl className={styles.details}><div><dt>Operação</dt><dd>{review.label}</dd></div><div><dt>Aprovação</dt><dd>{review.input.approvalReference}</dd></div>
 {review.action==="schedule_lifecycle_job"?<><div><dt>Licença</dt><dd>{review.input.licenseId}</dd></div><div><dt>Início UTC</dt><dd>{dateLabel(review.input.runAt)}</dd></div><div><dt>Expiração UTC</dt><dd>{dateLabel(review.input.expiresAt)}</dd></div><div><dt>Recuperação automática</dt><dd>{review.input.recoverExpired?(review.input.operation.kind==="RENEW_PROOF"?"Nova prova do mesmo comando não tentado, sem nova cobrança":"Uma substituição, mesma fatura, nova prova, sem reenvio cego"):"Não autorizada"}</dd></div>{"input" in review.input.operation?<div><dt>Fatura e autorização da decisão</dt><dd>{review.input.operation.input.invoiceId} · {review.input.operation.input.approvalReference}{"consentReference" in review.input.operation.input?" · "+(review.input.operation.input.consentReference??"Revisão de estorno"):""}</dd></div>:null}</>:null}</dl>
 <form className={styles.reviewForm} onSubmit={confirm}><label>Senha FM para agendamento<input type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} disabled={locked||busy}/></label>
 <button type="submit" className="button" disabled={locked||busy||!password.trim()}>{uncertain?"Repetir mesmo agendamento":"Confirmar agendamento"}</button>
 {!uncertain?<button type="button" className="button" disabled={locked||busy} onClick={()=>{setReview(null);setPassword("");}}>Voltar</button>:null}</form></>:
 <form className={styles.reviewForm} onSubmit={open}><label>Operação comercial agendada<select aria-label="Operação comercial agendada" value={selected} onChange={e=>{setSelected(e.target.value);setConsent("");setRecoverExpired(false);}} disabled={locked||busy} required><option value="">Selecione</option>{candidates.map(c=><option key={c.key} value={c.key}>{c.label}</option>)}</select></label>
 <label>Início do agendamento (UTC)<input type="datetime-local" value={start} onChange={e=>setStart(e.target.value)} required disabled={locked||busy}/></label>
 <label>Fim do agendamento (UTC)<input type="datetime-local" value={end} onChange={e=>setEnd(e.target.value)} required disabled={locked||busy}/></label>
 <label>Referência de aprovação do agendamento<input value={approval} onChange={e=>setApproval(e.target.value)} maxLength={255} required disabled={locked||busy}/></label>
 {candidate?.consent?<label>Consentimento do agendamento<input value={consent} onChange={e=>setConsent(e.target.value)} maxLength={255} required disabled={locked||busy}/></label>:null}
 {view.capabilities.recoveryEnabled&&candidate?<label><input type="checkbox" checked={recoverExpired} onChange={e=>setRecoverExpired(e.target.checked)} disabled={locked||busy}/>Autorizar uma recuperação automática de comando expirado, na mesma fatura e janela</label>:null}
 <button type="submit" className="button" disabled={locked||busy||!candidate||!!active||!refOk(approval)||candidate.consent&&!refOk(consent)}>Revisar agendamento comercial</button>
 {active?<p role="status">Já há agendamento ativo para esta licença.</p>:null}</form>}
 {message?<p role={uncertain?"alert":"status"}>{message}</p>:null}
 <h3>Histórico de agendamentos</h3>
 {jobs?.items.length?<ul className={styles.records}>{jobs.items.map(j=><li key={j.id}><strong>{labels[j.kind]??j.kind} · {labels[j.state]??j.state}</strong><p>Licença {j.license_id} · tentativas {j.attempts}/12 · janela {dateLabel(j.run_at)} a {dateLabel(j.expires_at)} · próxima consulta {dateLabel(j.next_at)}</p>{j.command_id?<p>Comando {j.command_id} · consulte o recibo na fila.</p>:null}
 {j.recoverExpired?<p>{j.recoveryDisabled?"Recuperação desabilitada.":j.recoveryCompleted?"Nova prova confirmada no comando original.":j.kind==="RENEW_PROOF"?"Recuperação autorizada: nova prova do mesmo comando não tentado, até "+dateLabel(j.expires_at)+".":"Recuperação autorizada: uma substituição, até "+dateLabel(j.expires_at)+"."}{j.recoveryFailures? " Falhas de recuperação: "+j.recoveryFailures+"/12.":""}{j.kind==="RENEW_PROOF"&&j.renewalRecoveryAttempts!==undefined?" Tentativas de nova prova: "+j.renewalRecoveryAttempts+"/12.":""}{(j.recoveryFailures===12||j.renewalRecoveryAttempts===12)&&!j.recoveryCompleted?" Limite atingido — revisão necessária.":""}</p>:null}
 {j.recoveryOf?<p>Substituição do agendamento {j.recoveryOf}; não cria nova cobrança.</p>:null}
 {writable&&!locked&&!busy&&!review&&j.state==="admitted"&&j.recoverExpired&&!j.recoveryDisabled&&!j.recoveryCompleted&&!jobs?.items.some(child=>child.recoveryOf===j.id)?<button type="button" className="button" disabled={!refOk(approval)} onClick={()=>{setReview({action:"disable_lifecycle_recovery",label:"Desabilitar recuperação de "+j.id,input:{jobId:j.id,approvalReference:approval}});setPassword("");setUncertain(false);setMessage("");}}>Revisar desativação da recuperação automática</button>:null}
 {writable&&!review&&j.state==="pending"?<button type="button" className="button" disabled={locked||busy||!refOk(approval)} onClick={()=>{setReview({action:"cancel_lifecycle_job",label:"Cancelar "+j.id,input:{jobId:j.id,approvalReference:approval}});setPassword("");setUncertain(false);setMessage("");}}>Revisar cancelamento de agendamento</button>:null}</li>)}</ul>:<p>Nenhum agendamento nesta consulta.</p>}
 </section>;
}
