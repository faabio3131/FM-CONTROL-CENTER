# IRON Go-Live P0 — Cakto transport and decimal compatibility

Base: `94c77cb9e305f60e18021b5190c75f75aed45462`. INFRA-04 and IRON_CAKTO_V1 remain authoritative. Candidate only; no production changes.

## FATO (23–24 December UTC)
- Credit run [51312923592](https://github.com/faabio3131/FM-CONTROL-CENTER/actions/runs/51312923592), job 158516461232: curl 28, connection timeout at 35 s.
- READ run [51294866714](https://github.com/faabio3131/FM-CONTROL-CENTER/actions/runs/51294866714), job 158454962771: curl 7, app.fmcommand.com.br:443 connection failed after 14.748 s.
- Both gates passed and enabled configuration was true. No HTTP response, hence no proof of token rejection, route mismatch or TLS failure. The upstream network/VPS cause is not established from runner logs alone.
- Same SHA and enabled gate successfully performed full worker steps on 24 Dec: credit [51627812221](https://github.com/faabio3131/FM-CONTROL-CENTER/actions/runs/51627812221), READ [51613306073](https://github.com/faabio3131/FM-CONTROL-CENTER/actions/runs/51613306073), entitlement [51607785751](https://github.com/faabio3131/FM-CONTROL-CENTER/actions/runs/51607785751). This is transport recovery, not proof of settlement or actual non-idle work.
- The three workflow candidates classify transport exits with sanitized categories, keep explicit opt-in and HTTP/body validation, bounded connection and request budgets, do not replay POST, and restrict real dispatch to main. No duplicate schedulers. Investigate any recurrence through timestamp-correlated proxy/firewall/host logs; do not widen firewall, relax TLS, expose tokens or rerun a disputed financial mutation.

## Cakto public API cutover 02/02/2027
Provider notice dated 23/12: selected response fields change from number to decimal string: product/offer price (including order product), order-bump referencePrice, create-payment offer price, commissionValue, commissionAdditionalInstallmentInterest, customer totalSpent/averageOrder/totalsByCurrency, subscription risk/churn monetary fields. Existing inputs and webhook payload stay unchanged.

Source inventory at base: `src/infrastructure/subscription/cakto-payment-provider.ts` is the public API adapter. No consumer of the listed changed monetary fields was found under src/ or tests/ at base. It reads OAuth, order identity, product/offer IDs, dates, subscription identity/status and top-level order.amount (not listed for change), with exact decimal-to-cents number|string parsing already present. Hosted offers are internal safe integer minor units; public create-payment is not called. No speculative consumer, parser or webhook change. Added positive number/string authenticated proof for subscription/credit, with tolerated unused nested price/commission fields and malformed or mismatched amount negatives. Any future consumer must explicitly normalize its own field using exact decimals and preserve currency; never change internal integer contracts on the basis of this notice.

## Gate
Tests use only synthetic fixtures, no payment, provider API, production changes, merge or deploy. Candidate CI and human review required; current physical routing/host cause remains separate.

## Complemento operacional e gate de dependência (24/12)
Coleta de leitura no host confirmou proxy iniciado 23/12 às 12:47:19 UTC, posterior aos erros 09:12:12 e 10:46:42 UTC; endpoints públicos retornaram 200 após recuperação. A relação temporal é consistente com indisponibilidade de infraestrutura, não prova mecanismo físico ou regra de firewall específica.

CI inicial da #249: F21 51629058490 e Cognitive 51629058386 falharam somente no Runtime dependency audit por GHSA-q747-mqgr-4gh7/CVE-2026-141323. A dependência 1.7.12 já estava no base. Corrigida para 1.7.16 (versão mínima estável indicada pelo advisory oficial https://github.com/advisories/GHSA-q747-mqgr-4gh7), adaptador Drizzle na mesma versão e lock re-resolvido exclusivamente dos nós Better Auth afetados, sem force, legacy-peer-deps ou alteração do gate. Local: npm ci reproduzível, npm audit --omit=dev --audit-level=high retornou zero vulnerabilidades, typecheck e regressões P0 25/25 PASS. O Command usa organização/email+senha em src/infrastructure/auth/auth.ts; não foi identificado plugin phone-number no código. Nenhum dado de usuário, migration ou segredo manipulado. A atualização ainda exige CI/auth PostgreSQL e aprovação antes de deploy.
