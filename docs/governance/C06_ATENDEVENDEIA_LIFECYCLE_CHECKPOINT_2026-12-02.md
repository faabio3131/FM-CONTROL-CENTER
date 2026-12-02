# C06 — execução interna AtendeVendeIA

CURRENT: Command 1e855c8199ff65c21dc6862521999152419c383c; Atende e3b9b39f4e3740115b1488244bd841f5b36fe97f. C05 pós-merge 197/197 etapas. C06 autorizada integralmente em 02/12/2026. Preserve contratos, catálogo e C04/C05, PRs concorrentes e separação de publicação.

C06-01: renovação paga explícita, discriminante renew.v1 em contrato idêntico ao consumidor, usa mesmo apply/receipt assinado, revisão/fingerprint, binding, decisão e outbox. Exige assinatura comercial ativa, vínculo anterior entregue sem divergência, prova local anterior sem estorno e fatura nova com period_end canônico e período contíguo. Reusa leitura PSP autenticada, sem cobrança nova. Permite renovar após vencimento natural, quando novo período pago cobre o instante de entrega, sem reativar PAST_DUE/CANCELLED/EXPIRED, sem inventar carência ou prorrata. C04 antigo continua rejeitando expiração. UI de preparação explícita, step-up existente. Contraparte #49 SHA 3c5f18d10adc5fc7f1d1def823888702995aefd8. Testes unit, PostgreSQL isolado e cross-runtime assinados. Nenhuma migração nova nesta unidade; CI ainda não certificada.

Restante: C06-02 migração de plano versionada e mudança atômica do binding; C06-03 suspensão e cancelamento com política nativa, effective dates e evidência PSP; C06-04 reativação paga e refund conciliado; C06-05 jobs idempotentes, reconciliação, UI e testes ponta a ponta. O fluxo de IRON e Assistant legado é referência técnica, não política comercial automaticamente aplicável. Não inferir carência, preço, prorrata, desconto ou direito a reembolso. C07 só após fechamento C06. Sem produção, gateway real ou alteração de dados. Certificação independente total Claude Code ao final.

## Checkpoint de contrato e renovação

Contrato receptor/emissor sincronizado com Atende `ea1f59d877a13859d8a50c18c31079d6c375e7ca`: schema explícito de transições, validado pelo mesmo transporte HMAC e recibo C04. Reforçada renovação: fatura não pode perder o fim de vigência depois da decisão; predecessor é revalidado também na confirmação de entrega. Emissão de transições não pagas ainda não está habilitada: decisão/outbox atuais exigem invoice_id único, não reutilizar a fatura nem inventar pagamentos. Migração de plano exige prova imutável da oferta alvo e mudança atômica do vínculo sob recibo. Reembolso confirmado não equivale a instrução para devolver dinheiro. Nenhuma política de cobrança nova aprovada por esta mudança.

## Reconciliação automática de recibos

O worker nativo existente agora seleciona, em lote limitado, entregas desconhecidas ou com lease vencido e orçamento de leitura disponível. Novo opt-in `FMCC_ATENDEVENDEIA_LICENSE_RECONCILIATION_ENABLED=true`, não configurado nesta sessão. Usa somente consulta autenticada de recibo, CAS e backoff existentes; nunca reenvia automaticamente um apply incerto. Teste PostgreSQL para resposta perdida, opt-in, isolamento, conclusão idempotente. Ainda não executa agenda de inadimplência ou comandos de transição não pagos.

## Fatura de renovação canônica

O endpoint de preparação existente aceita termos explícitos de renovação, sob autoridade FM + step-up e opt-in `FMCC_ATENDEVENDEIA_RENEWAL_INVOICE_ENABLED`. O repositório de billing usa a mesma assinatura ativa e o mesmo catálogo, valida o recibo predecessor, período contíguo e ausência de fatura/comando concorrente; idempotência inclui os termos. Cria apenas a fatura local pendente, nunca pagamento, cobrança ou licença. Sem geração automática de mês, alteração de preço, prorrata ou troca de assinatura. Ainda requer testes PostgreSQL de ponta a ponta, interface de preparação e qualificação do caminho de gateway; nenhuma flag ativada.

Adicionado teste PostgreSQL para preparação canônica de fatura, concorrência, replay, opt-in, ausência de cobrança automática e entrega após liquidação sintética. Também preservado discriminante de renovação na leitura administrativa. O teste foi publicado, não certificado até CI exata. A interface ainda não possui a ação específica de criação da fatura de renovação.
