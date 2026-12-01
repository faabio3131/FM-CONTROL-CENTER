# AtendeVendeIA — C08 e leitura C07 v1

## Alcance desta unidade

A continuidade autorizada em 30/11/2026 retoma o cronograma C00–C09 existente.
Reconcilia a PR #206 (`dcec8282625989a10e8c425a3323920958f7c00c`) sobre a main
`ca411fe07555cf8422be51f8690131d69cd5a2a1`, preserva o adapter universal e os
adapters nativos anteriores e acrescenta a conexão do novo AtendeVendeIA.
Repositório da contraparte: `faabio3131/ai-sales-saas-vendedor-ia`.

Este SaaS usa slug `atendevendeia`. O produto antigo `vendeatendeia`, o
Assistant Base e seus contratos C04/C05/C06 continuam distintos. O catálogo
BASIC/STANDARD/PRO/PREMIUM da contraparte e suas regras T12 não mudam nesta
unidade. C08 e C07 de leitura não certificam entrega de licença, enforcement de
quota, lifecycle, cobrança, homologação externa ou disponibilidade produtiva.

## Contrato e autoridades

| Perfil nativo | Tipo de fonte / mapping | SecretRef |
|---|---|---|
| Assinatura local | `atendevendeia-commercial-v1` | `file:fmcc-atendevendeia-commercial-read-binding` |
| Uso cognitivo registrado | `atendevendeia-operational-usage-v1` | `file:fmcc-atendevendeia-usage-read-binding` |

Os dois perfis implementam `POST /internal/v1/command/read`, schema
`atendevendeia.command.read.v1`, HMAC-SHA256 de requisição e resposta e nonce
persistido no receptor. Cada fonte tem sua própria chave e binding. O adapter
universal receptivo da PR #206 conserva GET/Bearer e seu contrato independente;
sua presença não prova que a contraparte implemente esse protocolo.

A especificação completa dos bytes assinados fica na contraparte, em
`docs/COMMAND_C08_READ_INTEGRATION.md`; os tipos espelhados estão em
`src/domain/integration/atendevendeia-read-contract.ts`. A assinatura da resposta
é verificada antes de JSON/DTO, seguida de identidade exata, nonce, kind, schema
e freshness. Origem HTTPS exata autorizada, TLS normal, redirects proibidos,
15 segundos máximos e 1 MiB máximo de resposta. Erro nunca é snapshot vazio.

O Command conserva a autoridade de seu domínio comercial e financeiro. A
leitura expõe somente tenant local mínimo, assinatura local, entitlement
observado e catálogo local sem preços. Dados de consumidor, contatos,
conversas, prompts, notas fiscais e faturamento dos estabelecimentos não
integram a resposta. A leitura não autentica usuários nem altera direitos.

Uso cognitivo é quantidade de eventos persistidos na janela, inclusive falhas;
não equivale a reservas de quota ou cobrança ao cliente. Tokens conhecidos e
eventos sem medição ficam separados. O subtotal de custo estimado em micro USD
preserva contagens desconhecidas e baseline sem modelo pago. Não é fatura do
provider, custo global conhecido, moeda comercial ou comprovação de pagamento.

## Configuração privada, somente em ambiente autorizado

As flags dos dois sistemas ficam OFF por padrão. No Command:
`FMCC_ATENDEVENDEIA_READ_ENABLED=true` e
`FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE=<arquivo-privado-absoluto>`.

O arquivo contém `schema_version: fmcc.atendevendeia-read-bindings.v1` e uma
lista `bindings`. Cada entrada tem `keyId`, `commandTenantId`,
`commandProductId`, `commandSourceId`, `kind` (`commercial` ou `usage`),
`origin`, `secretFile`, `enabled` e `expiresAt` ISO UTC. Os IDs são os registros
canônicos persistidos, nunca seletores livres do navegador. Source.config
contém apenas `baseUrl` e, para uso, `windowDays` de 1 a 31.

Arquivos privados são 0400/0600, dono do processo, um link, não symlinks,
tamanho limitado e sem alias de diretório no Command. Secrets são ASCII
imprimível de 32 a 4.096 caracteres, removendo espaços externos. Não copiar
conteúdo de chave para Source.config, frontend, Git ou logs. Chaves, arquivos e
fontes dos domínios são separados. O receptor mapeia o binding para os tenants
locais autorizados; a requisição não pode escolher novos tenants.

Ausência, ambiguidade, expiração, rotação ou revogação negam a leitura. Registry
e chave são relidos antes/depois do I/O. Produto e fonte persistidos também são
revalidados. Produto só é ativo se seu estado canônico for exatamente `active`.

## Ingestão atômica e observação

Somente os dois perfis Atende exigem `ingestBoundBatch`. O runtime congela a
fonte antes da consulta. A transação PostgreSQL bloqueia produto e fonte nessa
ordem, revalida o vínculo e grava todo o lote com proveniência e deduplicação.
Falha de qualquer inserção reverte o lote. Revogação confirmada antes da
aquisição do lock impede ingestão; revogação concorrente espera um lote já
autorizado terminar e impede o próximo. Não há rede sob os locks.

Health confirma apenas o protocolo autenticado daquela fonte. Não certifica
providers, assinatura ativa de todos os clientes ou funcionamento produtivo.
Coverage informa explicitamente o que não é integrado. O painel de fontes
oferece os dois perfis, a leitura comercial e a leitura de uso; a página do
produto apresenta fatos permitidos por tenant/produto/fonte e mantém RBAC.

## Aceite reproduzível

1. Testes unitários de protocolo, schema, isolamento, RBAC e indisponibilidade.
2. Firestore 1.19.8/Java 21 isolado: tenant canônico, complete-window, nonce
   concorrente/replay, ausência explícita e preservação do domínio comercial.
3. PostgreSQL 18 descartável: lote completo, rollback, dedupe, produto inativo,
   rebinding e revogação enquanto locks são disputados.
4. `node scripts/atendevendeia-cross-runtime.mjs`, com
   `ATENDEVENDEIA_FIXTURE_ROOT` apontando à contraparte pinada: conectores reais,
   HTTPS com CA sintética confiada, router real, Firestore e PostgreSQL reais.
   Duas contas e quatro bindings independentes; nenhum bypass de TLS.
5. Foundation, PostgreSQL, F21, Cognitive e gate cruzado verdes no último SHA,
   revisão interna por outra passagem e CI da main após promoção autorizada.

O gate cruzado fica neste repositório privado e faz checkout por SHA do
consumer público. Código privado do Command não é copiado ao consumer. O
resultado executado, SHA e links das runs ficam no checkpoint e na PR #206;
descrição de teste não equivale a PASS.

## Limite de promoção

`deploy-contabo-command.yml` é acionado por push de código na main. Não foi
comprovado que o environment `production-contabo` tenha uma retenção efetiva
antes do deploy. A pré-autorização de merge técnico no cronograma não autoriza
produção: apresentar a candidata completa e seus gates antes da decisão de
promoção, sem alterar o workflow para contornar o limite.

Depois desta unidade, C04/C05/C06 específicos do AtendeVendeIA precisam de
contratos e aceite próprios para licença, reserva concorrente de consumo e
transições comerciais. A certificação completa V1 pelo Claude Code mantém
seu marco final; esta revisão interna não a substitui.
