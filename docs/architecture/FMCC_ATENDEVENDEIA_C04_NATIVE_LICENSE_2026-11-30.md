# AtendeVendeIA — C04 nativa de licença paga

Data: 30/11/2026, America/Sao_Paulo. Unidade C04 dos sete fluxos, associada a
F07/F14/F17; não reinicia o Plano Mestre F00–F22.

## Decisão e estado da engenharia

O Diretor Fábio aprovou expressamente D1–D4 da
[ADR-018 do AtendeVendeIA](https://github.com/faabio3131/ai-sales-saas-vendedor-ia/blob/3c5c41706045a69175541f54c62b78c4999e89bf/docs/ADR-018_COMMAND_C04_NATIVE_LICENSE_CONTRACT.md)
ao responder **“sim aprovo”** nesta sessão. Objeto do aceite: PR #47, revisão
documental `f7328026ddcc42cd24fc713a05ac4fbe7ba3964f`. Este documento registra a
aprovação recebida na conversa; não atribui ao Diretor um comentário GitHub.

A implementação parte de Command `3f784a698bdf15132fc6378af386fb6729ed70bf`
e Atende `1601c2c042f597e3aa49ed3b6046213dcf1a4404`. As PRs coordenadas registram
seus SHAs finais e gates. O preflight comercial e as contribuições da PR #236 foram reconciliados
na mesma candidata, preservando seus commits como ancestrais. Aprovação de construção não atesta
configuração real, IAM, pagamento, migrations operacionais ou go-live.

| Regra aprovada | Aplicação |
| --- | --- |
| D1 | Command autoriza licença paga e canonicamente liquidada; nenhuma concessão por webhook isolado, trial ou gratuidade |
| D2 | Oferta comercial imutável aponta para uma versão/hash do catálogo T12 e BASIC/STANDARD/PRO/PREMIUM |
| D3 | Janela UTC explícita e persistida; ativação vigente ou extensão paga contígua do mesmo plano ainda ativo |
| D4 | Assinatura local existente exige adoção específica, versão e fingerprint, consumidos atomicamente pelo receptor |

`atendevendeia` / `ATENDEVENDEIA` é o produto nativo desta integração.
`vendeatendeia` / `VENDEATENDEIA` é o Assistant legado. Seus contratos,
políticas de carência, preço, lifecycle e credenciais não são intercambiáveis.
O binding C08 continua somente leitura.

## Conciliação da candidata publicada

A PR #236 preserva o commit `09a7f75677a5d133be99890c469fb1bdca88aac2`
como ancestral, e a contraparte preserva `3452fa46` antes da implementação
completa. Os 56 arquivos da candidata comercial anterior foram revisados para
preservar capacidades úteis e retirar o segundo caminho de escrita incompatível.

| Contribuição anterior | Destino na candidata completa |
| --- | --- |
| Diagnóstico C01–C03 | Mesmo GET, serviço, consulta `READ ONLY REPEATABLE READ`, painel e testes; seus indicadores limitam-se ao que essa consulta comprova |
| Catálogo T12 | Três módulos estáticos, bytes/hash publicados e testes preservados; mapping usa o registro canônico |
| Segurança financeira | Adapter Asaas nativo, moeda/pagador/conta/valor/referência, sem redirects e sem coerção de tipo |
| Transporte | DNS público validado e IP fixado na conexão TLS; um único wire completo |
| Supervisão | Snapshot consistente, horário `asOf`, contagens completas e truncamento explícito |
| Ingresso administrativo | Organização FM, papel/permissão, Origin, senha do mesmo ator, JSON estrito e resposta privada sem cache |
| Migração publicada | SQL, snapshot e entrada 0027 preservados; transição 0028 bloqueia dados incompatíveis e escritores antigos |
| Protocolos e APIs mutáveis anteriores | Substituídos explicitamente pela API plural `atende-licenses`; o vetor first-paid existe somente como fixture de rejeição |

A antiga ação mutável de revogar binding pela console não aponta para tabelas
retiradas. A revogação vigente usa o procedimento privado do receptor,
`configureBinding`, com `enabled=false`, geração, expectativa de versão e
aprovação auditada. O painel oferece o handoff canônico para esse procedimento.

O requisito de publicação com migrations continua ligado à
[correção de rollback #237](https://github.com/faabio3131/FM-CONTROL-CENTER/pull/237).
O executável `/opt/fm/bin/deploy-app` é instalado separadamente no host: merge de
código não comprova atualização desse executável. Essa preparação operacional
não foi executada pela construção interna C04.

## Fonte de verdade e persistência

Billing existente continua responsável por produto, oferta, cliente, vínculo
externo, assinatura comercial, invoice, conta do gateway, pagamento e auditoria.
A C04 acrescenta a autoridade de entrega, sem recriar esse domínio.

| Tabela nova da migração 0028 | Finalidade |
| --- | --- |
| `fmcc_atende_native_license_mapping` | Congela oferta, preço/moeda/intervalo e plano/catálogo T12 |
| `fmcc_atende_native_license_binding` | Liga escopo comercial ao tenant local e mantém a revisão/fingerprint confirmados |
| `fmcc_atende_native_license_decision` | Persiste termos aprovados, operação, decisão e provas de liquidação com revisão monotônica |
| `fmcc_atende_native_license_outbox` | Guarda bytes/digest/ID imutáveis, claim/lease, contadores, confirmação e divergência |

A migração `0027_atende_native_paid_license` publicada na PR #236 é preservada
integralmente. A migração `0028_atende_native_license_consolidation` acrescenta o domínio
completo com nomes próprios. Ela bloqueia as cinco tabelas do perfil anterior
e recusa a transição se qualquer uma contiver registros, mantendo os dados para
reconciliação explícita. Após uma transição vazia, escritas no perfil substituído
são recusadas, impedindo que um processo antigo reative o outro contrato. Constraints e índices
compostos incluem tenant; triggers impedem alterar mapping, termos, corpo,
recibo e a oferta já mapeada. Contadores não retrocedem. Migrations foram
exercitadas somente em bancos descartáveis. Não executar rollback destrutivo de
tabelas que contenham recibos ou evidência financeira.

Uma oferta publicada não muda de preço, moeda, intervalo ou nome em lugar.
Novos termos usam novo `planCode` canônico; cada oferta imutável conserva
`mapping_revision=1` e `commercial_plan_revision=1`. O código admite o formato
C01, inclusive ponto, por exemplo `PRO.V1`; não amplia o formato dos IDs de
tenant/source/customer. O mapping deve existir antes da invoice. Uma invoice
anterior não recebe retrospectivamente uma oferta congelada diferente.

O catálogo é `atendevendeia.t12.v1`, SHA-256
`b4af217b5a9d0ad7907bb3d79e6d7ac335242937e526bcfd08d07dc1045be918`.
JSON, protocolo e fixture HMAC independentes são comparados byte a byte entre
os checkouts pelo gate cruzado. `subscriptions/{tenantId}` continua a projeção
autoritativa local do Atende; os leitores resolvem seu catálogo congelado.

## Operação administrativa e API

Página: `/dashboard/products/[productId]/billing/licenses`, acessível pelo
link da página comercial do produto nativo. O servidor exige organização FM
canônica, owner/admin e permissão comercial; toda mutação exige confirmação
por senha validada no servidor. O browser não fornece preço, resultado de
liquidação, autoridade de tenant ou conta de gateway.

`GET /api/billing/products/[productId]/atende-licenses` retorna mappings,
decisões, comandos, capacidades e opções canônicas. A resposta informa
truncamento nas listas de seleção; falha de leitura não é lista vazia nem
zero de negócio. As referências para preparar o binding privado do receptor
são derivadas do contrato persistido, sem material secreto.

`POST` na mesma rota aceita ações explícitas:

| Ação | Conteúdo, além de `password` |
| --- | --- |
| `publish_mapping` | `input: {planCode, localPlanCode, sourceRef}` |
| `prepare` | `input` com operação UUID, invoice/source/mapping, início/fim UTC, referência aprovada do pagador `cus_`, referência contratual e adoção/fingerprint quando aplicável |
| `verify_and_queue` | `decisionId`; executa GET autenticado no gateway e admite a outbox transacionalmente |
| `dispatch` | `commandId` pendente; o servidor lê os bytes persistidos |
| `reconcile` | `commandId`; consulta o recibo exato |
| `retry_exact` | `commandId`; repete somente a operação autorizada, após todos os gates de recuperação |

A prévia do painel mostra os valores canônicos antes da confirmação. A senha
é efêmera e limpa após a tentativa. Duplo envio não duplica a ação. Se a
resposta da preparação for perdida, o painel conserva o mesmo `operationId`
e conteúdo para recuperar a operação idempotente; não fabrica outra decisão.

Cadastro de fonte: `POST /api/sources`, também com step-up para o tipo nativo.
O painel fixa o contrato abaixo e solicita somente nome e origem HTTPS:

| Campo | Valor |
| --- | --- |
| `sourceType` | `atendevendeia-license-v1` |
| `authoritativeDomain` | `commercial-license` |
| `syncMode` | `push` |
| `mappingVersion` | `atendevendeia.command.license.apply.v1` |
| `secretRef` | `env://FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE` |
| `config` | Exatamente `{baseUrl: origem HTTPS}` |

Uma fonte cadastrada não prova que o destino está autorizado. O registro
privado do sender deve permitir a origem exata e o receptor deve possuir
tenant e binding de escrita válidos. Não há importação automática de grants C08.

## Liquidação e período

A fonte financeira é o billing canônico: invoice `paid`, pagamento do provider
`received`, produto/cliente/assinatura/conta/rota coerentes e GET autenticado
Asaas em ambiente `production` com resultado `settled_verified`. Contas sandbox
não autorizam licença, mesmo se o registro local estiver pago. O adapter Asaas
nativo preservado da candidata anterior valida moeda, pagador, conta, valor,
referência e resposta sem redirect. O cliente do Assistant legado permanece
inalterado; a autoridade nativa e suas provas têm escopo próprio.
Outros providers ficam fechados nesta versão. `CONFIRMED`, webhook ou campo
fornecido pelo browser não equivalem a liquidação.

O snapshot financeiro é conferido antes e depois do I/O. Cada observação entra
na auditoria existente com hash, IDs e resultado, junto da transição. A prova
tem validade de cinco minutos e revisão persistida crescente. A mesma invoice
não gera dois comandos; operação reapresentada com outro conteúdo é conflito.

O início e o fim são aprovados e armazenados explicitamente. Não derivar mês,
data de invoice ou janela de concessão do horário de webhook. Ativação inicial
exige `início <= agora < fim`. Extensão conserva o início corrente e exige
início da nova janela paga exatamente igual ao fim anterior, mesmo mapping e
assinatura ainda ativa/vigente. Expiração, troca de plano, suspensão,
cancelamento, prorrata e reativação pertencem à C06.

Para adoção, o operador revisa o snapshot local e prepara o ticket exato no
Atende. O ID estável da licença nasce na preparação Command e integra o
manifesto do receptor. Adoção não inventa histórico de pagamento, não reativa
registro expirado e não normaliza limites divergentes. As datas/IDs originais
que precisam ser preservados são validados no receptor.

## Configuração privada e ativação futura

Nenhuma chave real é exigida para os testes desta candidata. A instalação em
ambiente autorizado deve seguir o
[runbook privado do receptor](https://github.com/faabio3131/ai-sales-saas-vendedor-ia/blob/docs/command-c04-license-contract-20261130/docs/RUNBOOK_COMMAND_C04_NATIVE_LICENSE.md)
e manter separados o segredo HMAC C04, a identidade administrativa Firebase,
a credencial do gateway e o token do worker.

| Variável Command | Comportamento |
| --- | --- |
| `FM_COMMAND_PLATFORM_ORGANIZATION_ID` | Organização FM exata; não inferida do body ou header |
| `FMCC_ATENDEVENDEIA_LICENSE_ENABLED` | Entrega desligada por padrão; somente `true` habilita |
| `FMCC_ATENDEVENDEIA_LICENSE_PAYMENT_READBACK_ENABLED` | GET de liquidação desligado por padrão |
| `FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED` | Worker desligado por padrão |
| `FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE` | Caminho absoluto do registro privado do sender |
| `FMCC_ATENDEVENDEIA_LICENSE_WORKER_TOKEN` | Bearer próprio, 40–512 caracteres ASCII, não distribuído ao browser |

O registro segue `atendevendeia.command.license.sender-bindings.v1` e contém
`bindings` com exatamente `keyId`, `generation`, `commandTenantId`,
`commandProductId`, `commandSourceId`, `origin`, `secretFile`, `enabled` e
`expiresAt`. Origem HTTPS, IDs e geração devem coincidir com o escopo aprovado.
O segredo ASCII de 32–4096 caracteres fica somente no arquivo apontado.

Registro/chave exigem arquivo regular privado 0400/0600, mesmo UID do processo,
um hard link e caminho real sem symlink final ou ancestral. O leitor limita
bytes e confere alterações durante a leitura. Quando houver registro C08
configurado, seus IDs/caminhos/segredos também são verificados para impedir
reutilização, inclusive em entradas de leitura desabilitadas. Não imprimir
registro, chave, token ou cabeçalhos assinados em logs.

Sequência de instalação autorizada: confirmar cadastros/conta/rota; publicar
mapping antes de emitir invoice; preparar o contrato; revisar os dados de
handoff; usar dry-run da CLI Atende para binding/adoção; conferir chaves e
geração em ambos os lados; aplicar a configuração privada aprovada; habilitar
as flags previstas para o ambiente; verificar liquidação fresca; entregar e
conferir recibo. Não habilitar o worker antes da validação manual do escopo.

## Entrega, recuperação e observabilidade

O worker usa `POST /api/internal/workers/atende-license-outbox`, sem body,
Bearer independente e escopo FM derivado no servidor. Processa até dez pendentes
por ciclo. A outbox usa claim UUID, lease de 45 segundos e fence no fechamento;
o transporte tem deadline total de 15 segundos. Nenhuma chamada de rede mantém
locks da transação SQL.

| Estado/sinal | Conduta |
| --- | --- |
| `pending` | Pode despachar após revalidar autoridade/prova/vigência |
| `processing` | Claim ativo; outro worker não conclui nem substitui a tentativa |
| `unknown` | Consultar recibo do mesmo comando; timeout não prova ausência de commit |
| `delivered` | Recibo histórico validado; não equivale a direito vigente ou situação financeira atual |
| `blocked` | Precondição impediu envio; inspecionar causa, sem contornar com novo ID |
| `canonical_changed_after_delivery` | Preservar recibo e revisar mudança financeira; nenhuma compensação remota automática |
| `current_projection_diverged` | Preservar histórico e bloquear extensão; reconciliar origem/fingerprint |

Tentativas de aplicação são limitadas a três e consultas a doze por comando.
O backoff persistido começa em 30 segundos, cresce exponencialmente e limita-se
a 300 segundos. Não há reset automático. Uma rejeição antes da rede é
registrada; erros de transporte são sanitizados e não expõem credenciais.

`NOT_FOUND` assinado significa apenas ausência observada naquele instante.
`retry_exact` requer uma observação recente e compatível, nova revisão de
prova por GET depois dela, autoridade e período válidos, backoff e orçamento.
Reenvia o mesmo ID/corpo; a inbox Firestore e o CAS impedem outro efeito. Uma
operação nova não ultrapassa decisão anterior sem resolução. O worker não
repete automaticamente resultados incertos.

Não há atomicidade distribuída SQL/rede/Firestore. Mudança financeira durante
a rede pode coexistir com aplicação remota: registrar e revisar, nunca alegar
rollback remoto. A consulta de recibo histórico mantém sua identidade mesmo
após revisão posterior, fim da validade ou consumo da adoção. Uma autoridade
revogada não recebe essa consulta. Não remover recibos, state ou provas para
“recomeçar” a operação.

## Gates e encerramento

O workflow `.github/workflows/atendevendeia-c04-license-cross-runtime.yml`
fixa o SHA público da contraparte, confere protocolo/catálogo/fixture e executa
o sender e o receptor reais por HTTPS com CA sintética normal, PostgreSQL
descartável e Firestore Emulator. O simulado externo é o GET PSP sintético;
nenhum gateway real é consultado ou cobrado. O teste de falha preserva os
mesmos bytes e o reinício do receptor comprova o recibo durável.

`tests/billing-atende-native-license-postgres.test.ts` integra o gate SQL
existente. Testes de protocolo, autorização, UI/SSR e browser completam a
matriz; build, lint, typecheck, verificação de migration, regressão e gates
existentes continuam obrigatórios. A CI deve ser conferida nos HEADs exatos
das duas PRs. Evidência de uma branch anterior não certifica alteração posterior.

Depois da C04 interna fechada, C05 trata reserva/enforcement local de consumo;
C06 trata lifecycle. A leitura C07/C08 não certifica esses domínios. A auditoria
independente integral Claude Code continua reservada ao encerramento V1.0.
Merge na main do Command aciona o workflow Contabo: a promoção precisa tratar
esse efeito operacional, sem desabilitar ou contornar a implantação.


## Hardening C04 — 01/12/2026

A referência `cus_` do pagador deve ser a identidade externa já cadastrada no cliente financeiro canônico, no tenant da fatura. O campo na UI é somente leitura e a API valida a igualdade; o readback usa o valor do banco, incluindo-o no fingerprint revalidado. Não há nova autoridade de pagador. Referência não cadastrada ou divergente bloqueia a concessão. O HMAC inclui a geração decimal obrigatória do emissor; o corpo imutável, nonce durável e recibo permanecem. A autorização financeira, claim, prazo e chave são revalidados imediatamente após DNS e antes de abrir o socket, e o fence posterior distingue evidência histórica de autorização nova. Falha de finalização local mantém resultado incerto e não autoriza novo apply; o worker observa o estado durável e nunca presume bloqueio. Testes negativos adicionados; certificação do novo par depende da CI exata.
