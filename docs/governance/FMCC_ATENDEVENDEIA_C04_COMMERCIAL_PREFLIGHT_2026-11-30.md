# AtendeVendeIA — entrada C01–C03 para C04

Data: 30/11/2026, America/Sao_Paulo. Limite do diagnóstico inicial C01–C03.
A [PR #236](https://github.com/faabio3131/FM-CONTROL-CENTER/pull/236) também contém
[a C04 nativa completa](../architecture/FMCC_ATENDEVENDEIA_C04_NATIVE_LICENSE_2026-11-30.md).
Validação e revisão devem ser registradas no SHA publicado de cada escopo.

## Unidade e autoridade

A continuidade do Diretor retoma C04 do cronograma canônico após a integração
de C08/C07: [Command #206](https://github.com/faabio3131/FM-CONTROL-CENTER/pull/206),
main `3f784a698bdf15132fc6378af386fb6729ed70bf`, e
[Atende #46](https://github.com/faabio3131/ai-sales-saas-vendedor-ia/pull/46),
main `1601c2c042f597e3aa49ed3b6046213dcf1a4404`.

Esta unidade implementa a entrada explicitamente prevista: comprovação dos
vínculos comerciais existentes e identificação das provas ausentes. Não
implementa a entrega de licença. O diagnóstico por si só não encerra C04, cuja entrega depende da candidata
completa e dos seus gates; C05 e C06 permanecem posteriores. A
[ADR-018 na PR #47](https://github.com/faabio3131/ai-sales-saas-vendedor-ia/pull/47)
é a especificação da contraparte. D1–D4 foram aprovadas expressamente pelo
Diretor nesta sessão, e a candidata completa implementa esse aceite. A autorização existente de engenharia C04
não depende de aprovar novamente HMAC, CAS, testes ou isolamento.

O plano mestre F07/F14/F17 e o WP C04 continuam sendo as referências. Esta
unidade não cria outro cronograma. Command conserva autoridade contratual e
financeira; o novo produto `atendevendeia` conserva tenancy, catálogo T12 e
entitlement local. O legado `vendeatendeia`/Assistant não é um alias.

## Inventário de entrada confirmado antes da construção nativa

| Relação | Fonte reutilizada | Limite da prova |
|---|---|---|
| Organização e produto | Sessão Better Auth, `productDefinitions` | Produto deve pertencer à organização e ter slug nativo exato |
| Cliente e tenant externo | `billingCustomers`, `billingCustomerBindings` | Binding cadastrado não prova titularidade do tenant na vertical |
| Assinatura e fatura | `billingSubscriptions`, `billingInvoices` | Todos os IDs de produto/cliente/assinatura devem coincidir |
| Plano | `billingProductPlans` | Cadastro genérico é mutável; não há mapping nativo imutável T12 |
| Gateway | Conta referenciada pela fatura | A rota atual de produto não substitui o histórico da fatura |
| Pagamento | `billingProviderPayments` | Registro local não é atestado de liquidação |
| Vigência | `paidThrough`, `periodEnd` | Não fornecem início contratual; `createdAt` não o substitui |

O `CanonicalBillingService.reconcile()` genérico, restrito ao Asaas sandbox,
aceita `RECEIVED` ou `CONFIRMED`; `markInvoicePaid()` normaliza ambos para
fatura `paid` e pagamento `received`. Logo, esse par local não preserva a
distinção necessária para afirmar `settled_verified`. O readback mais estrito
do Assistant legado possui pagador/conta/valor/referência e freshness próprios,
mas seu guard exige `vendeatendeia`. Não remover esse guard nem consumir sua
evidência como se fosse nativa do novo SaaS.

Fontes: `src/application/billing/canonical-billing-service.ts`,
`src/infrastructure/billing/postgres-canonical-billing-repository.ts`,
`src/application/billing/vende-payment-readback-service.ts` e
`src/infrastructure/billing/asaas-vende-payment-readonly-client.ts`.
Nenhum desses caminhos financeiros foi alterado nesta unidade.

## Contrato do diagnóstico

`AtendeLicensePreflightService` exige `billing:read`, papel owner/admin e a
organização corporativa definida em `FM_COMMAND_PLATFORM_ORGANIZATION_ID`.
O tenant vem exclusivamente da sessão. A lista mostra até 50 faturas do
produto, com indicador explícito de truncamento; opções não concedem autoridade.

`GET /api/billing/products/:productId/atende-license-preflight` aceita somente
um `subscriptionId` e um `invoiceId`. Parâmetros desconhecidos, repetidos ou
ausentes são rejeitados. A resposta usa `private, no-store`, inclusive nos
erros. Respostas não contêm credenciais, referências privadas de PSP, dados
de pagador ou dados de consumidor.

O repository executa leitura PostgreSQL `REPEATABLE READ`, `READ ONLY`.
As consultas preservam tenant/produto/cliente/assinatura/fatura/conta; os
serviços revalidam o escopo dos registros retornados. Uma ausência permanece
ausência; inconsistência ou cadeia estrangeira nunca concede uma prova.
Não há consulta de rede, ingestão C08, mutação financeira, adoção de legado,
criação de vínculo, outbox ou concessão de licença.

Schema: `fmcc.atendevendeia-license-preflight.v1`.

- `diagnosticOnly=true`;
- `deliveryEligible=false`;
- `licenseGranted=false`;
- `financialSettlementVerified=false`;
- `verdict=incomplete|inconsistent`, sem estado `ready`;
- cada check distingue `observed`, `missing`, `inconsistent` e `not_proven`.

As provas nativas — mapping imutável, início contratual, liquidação atual
autenticada, titularidade do tenant e binding de escrita — permanecem
`not_proven` **neste diagnóstico**, que não consulta os novos controles C04,
inclusive quando todos os registros locais existem.
O diagnóstico deliberadamente não usa `paidThrough`, `createdAt`, `planCode`
ou C08 para preencher essas provas. O source/receptor nativos validam essas autoridades separadamente; alterar
somente esses indicadores não constrói o licenciamento.

A página de billing do produto oferece seleção de fatura e apresentação em
português para a organização FM autorizada. O formulário faz GET. O serviço
revalida a cadeia selecionada numa consulta consistente, sem confiar nos IDs
oferecidos pelo navegador. Erro e lista vazia possuem apresentações distintas.

## Segurança e aceite

| Risco | Controle e evidência exigida |
|---|---|
| Tenant, produto ou assinatura trocados | Sessão canônica, filtros compostos e negativas em unit/PG/API |
| Pagamento da outra conta | Correspondência explícita gateway/fatura; inconsistência nunca é sucesso |
| Status pago promovido a licença | Flags de diagnóstico falsas e cinco provas nativas ausentes explícitas |
| Leitura de momentos diferentes | Transação consistente somente leitura; teste de concorrência quando aplicável |
| Lista truncada ou fonte indisponível | Indicador de limite e estado de erro, sem representar ausência universal |
| Vazamento de segredo/PII | Select de campos mínimos, DTO explícito, erros sanitizados e teste de projeção |
| Operação financeira involuntária | Sem port de rede ou escrita; testes do banco preservam registros e auditoria |
| Registros legados confundidos | Slug exato; `vendeatendeia` recusado; contratos anteriores preservados |

Gates desta candidata: lint, TypeScript, build, secret scan, unidade, API,
renderização, PostgreSQL 18 descartável e regressão dos workflows existentes.
O Billing PostgreSQL passa a executar um passo dedicado ao preflight; um
skip na regressão geral não equivale ao PASS desse passo. Revisão interna em
passagem separada e CI do SHA exato continuam obrigatórias. Nenhum número de
testes ou resultado é presumido nesta especificação.

## Retorno e continuidade

Reverter somente os arquivos do diagnóstico retira apenas sua leitura.
A construção nativa acrescentada na mesma candidata possui migration e
registros próprios; consultar seu contrato de retorno antes de reverter C04. O defeito legado de rollback
operacional com migrations, registrado na PR #206, permanece na sua unidade
própria e deve ser corrigido antes de publicar mudanças que usem esse caminho.

A mesma candidata passou a incluir mapping imutável, evidência financeira
nativa, janela contratual rastreável, binding de escrita, receptor/outbox e
ACK/reconciliação no perfil de primeira concessão paga. Seus gates, inclusive
PostgreSQL–HTTPS–Firestore, são próprios e não se tornam verdes pelo preflight. As escolhas
materiais da ADR-018 sobre trial/gratuidade, extensão versus C06 e adoção de
registros existentes devem ser decididas sem bloquear os componentes
independentes. Nenhuma dessas escolhas foi aprovada por este diagnóstico.

Merge na main pode acionar publicação Contabo. Esta candidata permanece em
Draft enquanto o bloco C04 não estiver completo e enquanto não houver a
autorização operacional aplicável; não alterar os controles de implantação.
