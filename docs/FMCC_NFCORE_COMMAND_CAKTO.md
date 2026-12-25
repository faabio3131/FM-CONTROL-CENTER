# NFCore vendido pelo FM Command + Cakto (Bloco Comercial 1)

Decisão do proprietário em 25/12/2026: o NFCore é vendido 100% pelo Command com a
Cakto; a venda direta Cakto → NFCore foi desligada no NFCore (nf-core-v001 #757).

## Peças

| Peça | Onde |
|---|---|
| Planos canônicos a partir das ofertas configuradas | `POST /api/billing/products/{productId}/nfcore-plans/publish` (owner/admin, `PUBLICAR_PLANOS_NFCORE`, senha) |
| Checkout assinado vindo do NFCore | `GET /api/billing/nfcore/checkout?plan&price&acq&exp&kid&sig` → 303 para a oferta Cakto com `sck=<assinatura Command>` |
| Webhook Cakto do NFCore | `POST /api/webhooks/nfcore/cakto` (HMAC, só registra) |
| Conferência autenticada na Cakto | `POST /api/internal/billing/nfcore/inbox/process-one` (token de worker) |
| Entrega assinada ao NFCore, em ordem | `POST /api/internal/billing/nfcore/outbox/process-one` (token de worker) |
| Troca de plano | `POST /api/billing/products/{productId}/nfcore-plan-change` (owner/admin, `TROCAR_PLANO_NFCORE`, senha) |

## Regras

- O webhook sozinho não libera nada: cada evento passa pela leitura autenticada da
  Cakto (`confirmFinancialEvent`) antes de virar evento para o NFCore.
- Cada assinatura entrega um evento por vez, na ordem; um evento recusado pelo
  NFCore (409) para os seguintes até revisão. A ordem é a sequência `seq` gravada
  com o lock da assinatura (`fmcc_nfcore_acquisition_link.next_event_seq`), nunca
  o `created_at` (migração 0032).
- Um pedido da Cakto é um fato só: a caixa de entrada deduplica pela chave
  normalizada do provedor (`pay:`, `late:`, `refund:`, `cancel:` + pedido), então
  `subscription_renewed` e `subscription_late_recovered` do mesmo pedido geram um
  único ciclo pago. Se o mesmo pedido chegar primeiro como renovação de uma
  assinatura ainda não aberta, o `purchase_approved` assume a linha e abre a venda.
- Fencing: antes de gravar qualquer efeito, o worker trava a linha da caixa de
  entrada e confere que o claim ainda é dele; com o lease vencido e retomado por
  outro worker, ele não grava nada.
- Cancelamento, estorno e chargeback viram `subscription_canceled`,
  `refund_confirmed` e `chargeback_confirmed`: o NFCore bloqueia novas emissões e
  novos CNPJs (nf-core-v001 #759), não só a cota de IA.
- Troca de plano: o FM aprova, o Command devolve o checkout da oferta nova com o
  mesmo `sck`; só quando esse pagamento é confirmado o NFCore recebe
  `subscription_plan_changed` com plano e cotas novos. A recorrência antiga deve
  ser cancelada na Cakto; avisos dela são ignorados, estornos dela ainda revogam.
- Worker desligado por padrão (`FMCC_NFCORE_COMMERCE_WORKER_ENABLED`), token próprio.
- Agendador: `.github/workflows/fmcc-nfcore-commerce-worker.yml`, a cada 5 minutos,
  confere até 12 observações na Cakto (`inbox`) e depois entrega até 12 eventos ao
  NFCore (`outbox`). Nasce **desligado**: o job agendado só roda com a variável do
  repositório `FMCC_NFCORE_COMMERCE_WORKER_ENABLED=true`, que o dono liga na virada
  comercial, junto com o segredo `FMCC_NFCORE_COMMERCE_WORKER_SECRET` (o mesmo valor
  do `.env` do servidor) e `FMCC_NFCORE_COMMERCE_WORKER_ENABLED=YES` no servidor.
  Sem a variável, ou com `false`, nada é chamado.
