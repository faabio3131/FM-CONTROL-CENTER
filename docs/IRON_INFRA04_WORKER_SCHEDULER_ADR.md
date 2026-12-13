# INFRA-04 — Decisão de execução dos workers IRON (2026-12-13)

## CURRENT versionado
| Worker | Cadência | Exclusão mútua | Gate |
| --- | --- | --- | --- |
| Asaas reconciliation | 15 min | fmcc-iron-asaas-verified-reconciliation | URL HTTPS aprovada + secret obrigatório |
| Outbox delivery | 10 min | fmcc-iron-governed-entitlement-outbox | URL HTTPS aprovada + secret obrigatório |
| Cakto credit delivery | 10 min | fmcc-iron-cakto-verified-credit | opt-in/opt-out explícito; credencial se ativo |
| Cakto entitlement delivery | 10 min | fmcc-iron-cakto-verified-entitlement | opt-in/opt-out explícito; credencial se ativo |
| Cakto READ reconciliation | 5 min | fmcc-iron-cakto-readback | opt-in/opt-out explícito; credencial se ativo |

Fonte: cinco workflows .github/workflows/fmcc-iron-*.yml. Configuração ausente/inválida falha com exit 1. Apenas false explícito representa desativação deliberada para Cakto; não equivale a entrega/homologação. Nenhum segredo é gravado neste documento.

## Avaliação de cron no servidor
GitHub Actions: preserva segregação de credenciais e os grupos de concorrência atuais, evidência por run e timeouts. Riscos: atrasos do scheduler externo, quota e dependência de conectividade.
Contabo/systemd timer: potencial redução da dependência do scheduler externo e chamadas privadas; introduz gestão de identidade/segredos e permissões no host, concorrência entre schedulers, manutenção/restart e monitoramento próprios. Cron simples sem exclusão mútua e supervisão não é suficiente.

**Decisão técnica:** manter, nesta candidata, o scheduler existente como única fonte de disparo. Não duplicar timers nem transferir os secrets. A avaliação interna está concluída; migração física não é requisito da correção fail-closed nem está comprovada. A decisão de corte físico exige inventário do host e homologação operacional separada.

## Gate de futura mudança operacional
1. Confirmar serviços, timers e workflows ativos, sem ler ou exibir valores de secrets; identificar proprietário e autoridade de cada worker.
2. Usar identidade dedicada sem root, secret references, acesso mínimo, HTTPS autorizado, timeouts, códigos de saída verificáveis e exclusão mútua. Manter idempotência/fences no banco; nunca substituí-los pelo scheduler.
3. Homologar em ambiente isolado: ausência de config, opt-out, 401/403/429/5xx, timeout, replay, lease expirado, restart e perda de conectividade; nenhuma cobrança real.
4. Validar métricas de atraso/fila, logs sem PII/secrets e alertas de falha. Comparar latência real com cadência atual.
5. Corte autorizado: desabilitar e confirmar ausência de execução antiga antes de habilitar novo timer; monitorar backlog, reconciliar resultados; rollback simétrico sem dois schedulers. Registrar evidências e gate humano quando necessário.

## Certificação
Testes shell de configuração usam apenas fixtures sintéticos e não chamam providers. CI da candidata cumulativa e auditoria independente permanecem exigidas. Este ADR não comprova a presença/ausência de configuração real, funcionamento físico, deployment ou GO-LIVE.
