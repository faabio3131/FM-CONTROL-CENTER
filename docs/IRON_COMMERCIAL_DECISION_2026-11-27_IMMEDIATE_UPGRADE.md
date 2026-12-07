# IRON FIT CORE — Registro de Decisão Comercial
## Adendo de 27/11/2026 — Alternativa A: Upgrade com ativação imediata

- **Decisão original:** 27/11/2026.
- **Adendo interpretativo confirmado pelo proprietário:** 07/12/2026.
- **Status:** APROVADA COMO POLÍTICA COMERCIAL; implementação física e homologação externa permanecem sujeitas a validação.
- **Autoridade comercial e financeira:** FM Command, com checkout Cakto validado e entrega governada de licença ao IRON.
- **Escopo:** assinatura FM Tecnologia → academia; não afeta financeiro academia → aluno.

### Política aprovada

1. **Elegibilidade:** somente upgrade para plano com valor integral superior dentro do mesmo ciclo `monthly` ou `yearly`. A contratação só é disponibilizada nos **cinco dias anteriores** ao fim do período pago `paidThrough`. Não disponibilizar downgrade nem troca de ciclo por esse contrato.
2. **Pagamento integral:** o cliente contrata o novo plano na Cakto pelo preço integral da oferta, com fatura canônica vinculada e conciliação no FM Command. Não há prorrata nem cobrança da diferença.
3. **Entitlements imediatos:** após a confirmação financeira legítima e reconciliada, o FM Command envia a mudança governada ao IRON; o plano superior libera **imediatamente** cotas e funcionalidades. A antecipação desses benefícios durante os últimos cinco dias é **intencional**, não um erro de transição.
4. **Recorrência anterior:** a assinatura substituída deixa de renovar. O cancelamento da recorrência anterior na Cakto precisa ser processado e verificado com idempotência e recuperação de falhas; não considerar um pedido de cancelamento como sucesso confirmado.
5. **Início do novo período pago:** a cobrança integral gera cobertura do próximo ciclo **a partir de `superseded.paidThrough`**, preservando o tempo já pago sem cobrança duplicada. A data de início da fruição dos benefícios superiores **não** coincide obrigatoriamente com o início da nova cobertura financeira.
6. **Calendário:** “30 ou 365 dias” foi utilizado na descrição comercial. O código atual representa as periodicidades como **1 ou 12 meses calendário** (`setUTCMonth`). Preservar isso até revisão específica, inclusive para finais de mês e ano bissexto.
7. **Segurança:** checkout iniciado ou pendente, webhook não verificado, refund ou status inválido **não** concedem licença. O estado operacional depende de Cakto → FM Command (ledger/outbox) → IRON, com escopo por academia, token S2S e idempotência.

### Rastreabilidade técnica

- `src/domain/billing/iron-upgrade-at-renewal.ts`: regra de elegibilidade, mesma periodicidade, preço superior e janela.
- `src/infrastructure/billing/postgres-product-billing-authority-repository.ts`: preparação da assinatura e invoice canônicas.
- `src/application/billing/cakto-iron-product-billing.ts`: conciliação do pagamento, preservação de `superseded.paidThrough`, substituição e outbox.
- `src/application/billing/iron-entitlement-outbox-worker.ts`: entrega governada dos entitlements.
- `src/application/billing/iron-superseded-cancel-worker.ts`: cancelamento da recorrência antiga.
- `tests/iron-upgrade-at-renewal.integration.test.ts`: expectativa histórica de emissão da transição imediatamente após pagamento com renovação futura.
- `iron-fit-backend/src/modules/product-entitlements/tenant-product-subscription-lifecycle.service.ts`: autoridade local dos direitos aplicados.
- `iron-fit-app/src/components/SaasBillingPanel.tsx`: comunicação ao proprietário.

### Auditoria Gemini de 06/12/2026

O achado `ALTO-01` classificou como possível divergência a entrega imediata de direitos quando a cobertura financeira do novo período inicia no vencimento anterior. **Com este adendo, a transição é decisão comercial intencional**. O achado deve ser reclassificado como **conciliação documental resolvida**, sem presumir certificação do runtime físico. As questões independentes de checkout legada, CI privada e homologações permanecem abertas.

### Gate de certificação e riscos remanescentes

- Validar testes automatizados em SHA final e CI cruzada sem enfraquecer gates.
- Confirmar operação e SHA físico na Contabo.
- Confirmar checkout, webhook financeiro Cakto válido, ledger, outbox, ativação imediata, período pago preservado e cancelamento da recorrência anterior sem duplicidade em ambiente oficialmente autorizado.
- Nenhuma mudança de lógica de preços, migração, pagamento ou checkout é autorizada por este registro documental.
- Não declarar `PRODUCTION HOMOLOGATED` sem comprovação operacional e externa.
