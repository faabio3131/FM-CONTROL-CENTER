## Cakto / FM Command V1 - commercial gate
- Authority: FM Command V1 owns platform invoices, payments, recurring cycles and license outbox; IRON owns entitlements. Never route this through Command V2 or academy-to-student finances.
- New additive V1 migration: 0021; never transplant V2 migration/snapshot.
- S2S checkout is OWNER plus step-up at IRON, authenticated with an independent token at FM Command; checkout requires the canonical invoice and official offer binding. Redirect alone never grants entitlement.
- Financial webhook events require official HMAC over raw request, timestamps and a unique payment reference; no customer-provided tenant scope, emails or CPF as authority.
- Connectivity-only compatibility: for `pix_gerado`, `boleto_gerado` and `checkout_abandonment`, if BOTH HMAC headers are absent, compare SHA-256 digests of the body secret in constant time and return ignored without a PaymentEvent. Never downgrade partial, invalid or stale HMAC. Body-only financial events remain rejected. The provider's dashboard fixture is not proof of actual HMAC delivery; live financial delivery remains a release gate. See https://docs.cakto.com.br/conceitos/webhooks.
- Delivered entitlements are idempotent and retryable via persistent outbox; worker must only activate the still ACTIVE paid subscription, never one cancelled or refunded meanwhile.
- OFFLINE CONFIGURATION REQUIRED: create real Cakto account offer IDs, checkout URLs, webhook secret, FM tenant/product bindings, control-plane token, and recurring worker schedule via secured runtime settings before opening live checkout.
- Actual Cakto purchase, refund and cancellation need separate provider-authorized execution evidence; synthetic HMAC/test PostgreSQL does not certify provider production.
- Gross billed metric is invoice face value at issuance (including pending, paid and refunded invoices/orders), not net revenue or cash received. Include canonical one-time AI credit orders in the same UTC-period snapshot as recurring invoices; they never contribute paid subscription coverage. Refunds do not net this gross metric. No external provider settlement claim.

### Financial READ reconciliation (candidate)
- Public HMAC ingress stores only normalized observation + SHA-256 in additive 0023; HTTP 200 queued is not payment confirmation. Nonfinancial connectivity notifications remain ignored. READ credentials are separate from RECEIPT and webhook secret.
- Scheduler uses repository variable FMCC_CAKTO_READBACK_ENABLED=true and runtime flag FMCC_CAKTO_READBACK_ENABLED=YES; neither is enabled by this change. Worker retrieves order and, for recurring, subscription and parent order, validates exact product, checkout path, price, currency, invoice, order membership and current status. No provider response or PII persisted; financial event fingerprint binds original and verified evidence. Fail closed on missing credentials, mismatch, stale/unsupported state, 429/5xx/timeout. Bounded retry + lease + owner step-up audited recovery, no external network in financial SQL transaction. If webhook persistence fails, provider manual re-delivery/reconciliation remains mandatory, not automatic.
- Real provider shape/credentials, webhook delivery, recurring and one-time order checkout binding must be homologated before activation. No external purchase or deployment in CI.

### Delta pós-auditoria IRON C01/C02 — 10/12/2026 (candidata)
- Cancelamento de recorrência: o achado LIMIT 2/múltiplas faturas não se confirma no caminho canônico. Renovação cria nova invoice/payment, mas o gateway event preserva external_reference da invoice original (sck), e o join exige essa auto-referência; o adapter valida parent_order. Preservado fail-closed para binding ambíguo, sem escolher pagamento arbitrário. Regressão PostgreSQL com três ciclos pagos.
- Checkout assistido: autorização agora exige tenant corporativo de billing IRON, billing:write, owner/admin e step-up do mesmo ator antes do lookup. Corpo limitado e estrito. Nenhuma operação de pagamento real.
- Entitlement outbox: claims esgotados e expirados são marcados blocked, sem novo envio, limpando token antigo e desbloqueando o FIFO conforme sua semântica terminal existente. Read-model prioriza assinatura ativa/past_due/suspended sobre upgrade pendente/cancelado. Regressões no mesmo gate PostgreSQL.
- Evidência/CI pendente na candidata; checkpoint IRON #243. Nenhum deploy, alteração de preço, credencial ou migration.

### 10/12/2026 — DELTA de fronteira legada e recuperação (candidata)
- #241 integrada após 6/6 CI e parecer independente delta aprovado. A rota de diferença de preço e a cotação histórica ficam exclusivamente em sandbox local explícito; produção jamais reabre esse mecanismo. Regra #317 permanece autoridade.
- Fila histórica Asaas: claims esgotados abandonados são bloqueados antes da seleção FIFO, com fence de token e escopo IRON/tenant; não habilita Asaas no lançamento. Inicialização de migrations permite nova chamada explícita após rejeição, sem fingir sucesso.
- Scripts de certificação com escrita exigem banco local descartável explícito, e restore smoke exige alvo distinto previsto, permissões 0700 e pg_restore fail-closed. Gates pendentes; sem deploy, migration física ou alteração financeira real. CURRENT backend #243.

### DELTA pós-auditoria — reversão e cobertura
Reembolso da última competência recalcula a vigência paga remanescente sem apagar a trilha da fatura. Assinatura cancelada não é reaberta por reembolso; entrega de cancelamento existente segue a cobertura remanescente. Recuperação paga exige prova do primeiro ciclo (inclusive histórico posteriormente revertido), sem usar competência revertida para nova cobertura. Regressão PostgreSQL no fluxo integral sintético; CI pendente. Sem alteração real de provider ou dados.

### Isolamento de capacidades agendadas
Cada rota usa token exclusivo: `FMCC_IRON_CREDIT_WORKER_SECRET`, `FMCC_IRON_ENTITLEMENT_WORKER_SECRET`, `FMCC_IRON_CAKTO_READBACK_WORKER_SECRET`. O workflow correspondente usa apenas seu segredo. Provisionar valores diferentes e verificar operação em homologação antes da promoção; não copiar o token de alertas. Falha/ausência de configuração deve impedir operações. Cancelamento de recorrência anterior tem resultado validado separadamente, inclusive `failed` e `not_configured`. Este delta não altera credenciais reais nem ativa rotinas externas.

O script `scripts/verify-iron-plan-change.mjs` valida consistência de extratos normalizados conforme #317 (não prova sua autenticidade). A antiga verificação de diferença reside apenas em fixture histórico para regressão de sandbox; nunca usar como critério comercial.
