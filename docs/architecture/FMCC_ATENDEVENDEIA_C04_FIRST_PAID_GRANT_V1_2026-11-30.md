# AtendeVendeIA — C04, primeira concessão paga nativa

Data: 30/11/2026, America/Sao_Paulo. Candidatas consolidadas:
[Command #236](https://github.com/faabio3131/FM-CONTROL-CENTER/pull/236) e
[Atende #47](https://github.com/faabio3131/ai-sales-saas-vendedor-ia/pull/47).
Estado: implementação interna candidata; os SHAs, gates e resultados finais
devem ser conferidos nessas PRs. Este documento não presume CI, merge ou deploy.

## Escopo e autoridade

A ordem de continuar o cronograma autoriza construir C04 após C08/C07.
Command mantém a autoridade comercial e financeira; a vertical autentica e
aplica os direitos locais. O perfil implementado é a **primeira concessão paga
para um tenant existente que ainda não tem assinatura local**. Esta seleção
implementa um caso positivo do contrato aprovado; não proíbe trial, gratuidade
ou outras modalidades no produto. Renovação, migração e reativação continuam
em C06. A adoção de uma assinatura anterior exige sua política própria e não
está implementada por este perfil. Nenhuma assinatura anterior é sobrescrita.

Configuração entregue significa plano e entitlements T12. A licença não cria
usuário, membership, role, unidade, canal, autonomia, conta PSP ou emissão fiscal.
O produto nativo é `atendevendeia` / `ATENDEVENDEIA`. O produto legado
`vendeatendeia` / `VENDEATENDEIA` e os adapters Assistant/Core não são aliases.

O diagnóstico C01–C03 continua sendo somente leitura e não vira autoridade de
concessão. As provas adicionais pertencem aos componentes nativos descritos
abaixo; alterar um indicador do diagnóstico não substitui essa cadeia.

## Fontes comerciais e persistência

Reutilizam-se os registros canônicos de produto, source, cliente, binding,
plano, assinatura, fatura, gateway e pagamento. A migration aditiva
`0027_atende_native_paid_license` acrescenta exclusivamente as provas e a
entrega que não existiam para este produto:

| Registro nativo | Responsabilidade |
|---|---|
| `fmcc_atende_license_write_binding` | Escopo completo, identidade estável, geração, destino e versão da configuração privada; revogação auditada |
| `fmcc_atende_license_plan_mapping` | Oferta/revisão, preço/moeda/intervalo e catálogo completo imutáveis |
| `fmcc_atende_license_contract` | Fatura, identidade de cobrança/pagador, janela explícita e referência documental rastreável |
| `fmcc_atende_license_payment_evidence` | Observação autenticada, proveniência, validade, resultado e invalidação da prova anterior |
| `fmcc_atende_license_outbox` | Comando, licença, bytes/hash imutáveis, lease, resultado incerto e recibo persistente |

Transações bloqueiam a cadeia exata e serializam a assinatura. Chaves únicas
impedem duas primeiras concessões da mesma assinatura/fatura. Triggers proíbem
alterar mapping, contrato ou payload de um comando já persistido. Todas as
mutações de preparação são feitas por owner/admin da organização FM, com
`billing:write`, reautenticação recente e auditoria na mesma transação. A
referência documental é uma declaração explícita do operador autorizado,
preservada na trilha; não é uma descoberta automática de contrato externo.

O início contratado é informado explicitamente. O fim deve coincidir com a
fatura canônica e estar coberto por `paidThrough`; nenhuma data deriva de
`createdAt` ou do momento em que uma mensagem chegou. O mapping deve coincidir
com a oferta, preço e intervalo canônicos. Alteração desses vínculos interrompe
a entrega para reconciliação; não altera o direito já aplicado na vertical.

## Liquidação nativa

`AsaasAtendePaymentReadOnlyClient` executa apenas GET no endpoint permitido do
ambiente configurado, sem redirect e com limite de tempo/tamanho. Confere
pagamento, pagador esperado, referência da fatura, valor, BRL, exclusão e
indícios de estorno/chargeback. Apenas `RECEIVED` sem divergências é
`settled_verified`. `CONFIRMED`, webhook isolado e o par genérico
`paid/received` não bastam.

Uma nova tentativa de observação invalida a elegibilidade anterior antes da
rede. Depois da resposta, a cadeia é relida sob bloqueios e comparada com o
fingerprint inicial. Falha, ambiguidade, mudança de pagador/conta/escopo ou
resposta tardia não deixam uma prova anterior utilizável. O prazo máximo da
evidência é 15 minutos e o replay da observação não o renova.

**Uma primeira licença paga exige conta de produção.** Observações sandbox
podem ser diagnosticadas, mas não autorizam uma licença produtiva. Nos testes,
o campo de ambiente é sintético e o GET do PSP é injetado; nenhuma cobrança,
credencial real ou API financeira externa é utilizada.

## Catálogo e protocolo compartilhados

Catálogo: `atendevendeia.t12.v1`.
SHA-256: `b4af217b5a9d0ad7907bb3d79e6d7ac335242937e526bcfd08d07dc1045be918`.
Os quatro planos BASIC/STANDARD/PRO/PREMIUM, suas features e limites foram
copiados sem alteração do T12. O consumidor preserva a referência em
`commandCatalog`; T12, retail, Evolution e C08 resolvem esse snapshot. Uma
versão/hash desconhecida ou um override divergente falha fechado. Assinaturas
locais sem metadados Command mantêm o comportamento anterior.

O contrato executável é byte a byte idêntico em
`src/domain/billing/atende-license-contract.ts` e
`src/commandLicense/contract.ts` do consumidor. Fixtures comuns fixam JSON,
hashes e assinaturas. O workflow cruzado compara esses arquivos e o catálogo.

| Operação | Caminho exato |
|---|---|
| Aplicar primeira concessão | `POST /internal/v1/command/licenses/apply` |
| Consultar recibo da mesma operação | `POST /internal/v1/command/licenses/receipt` |

O wire exige UTF-8 e JSON canônico: chaves de objetos ordenadas, arrays na ordem
normativa, sem whitespace ou LF finais. Parser estrito rejeita campos extras,
duplicados, schemas desconhecidos, IDs/datas inválidos e mais de 16 KiB.
Organização Command é um identificador opaco; os IDs comerciais UUID permanecem
distintos do identificador do tenant local.

HMAC-SHA256 usa domínios exclusivos de licença. A assinatura do pedido inclui
método, caminho, organização/produto/source, chave, timestamp, nonce e hash dos
bytes. A assinatura da resposta vincula caminho, nonce, status e corpo. O nonce
é da tentativa de transporte; `command_id` e o hash persistente identificam a
operação. Um retry conserva todos os bytes do comando e usa nonce novo.

O transporte de produção exige HTTPS, certificado válido e destino presente
na configuração privada. Resolve DNS, rejeita endereços privados/reservados e
fixa o IP validado na conexão. Não segue redirect, não aceita compressão e
limita resposta e duração. O adaptador TLS de loopback é exclusivo dos testes;
não existe flag de bypass de rede/TLS no adaptador de produção.

## Binding e transação no consumidor

O arquivo privado de chaves autentica o emissor; o documento
`commandLicenseBindings/{tenant}` autoriza o escopo completo de escrita.
Permissões C08 não são convertidas em escrita. Antes de ler assinatura, estado
ou recibo, a transação valida o binding atual e sua chave, identidade, estado,
validade e geração. Uma negativa de escopo não consulta o domínio estrangeiro.

Uma aplicação nova exige geração atual, revisão `1`, revisão esperada `0`,
fingerprint esperado `null`, ausência simultânea de assinatura/estado, tenant
canônico existente, catálogo conhecido e janelas contratual/financeira válidas.
Assinatura, estado de licença, inbox, nonce e auditoria são gravados na mesma
transação. Qualquer assinatura anterior, inclusive expirada ou inválida,
interrompe esse perfil sem alterá-la.

A identidade do binding permanece estável. Revogar mantém a geração e muda
`enabled/status`, com CAS e auditoria; publicar a próxima geração exige a
sucessora exata e identidade preservada. Remover só um arquivo não substitui a
revogação transacional. Chaves e configuração privada são revalidadas em cada
tentativa transacional e antes de responder.

Um recibo exato existente é reconhecido após a autorização atual e antes das
precondições de uma nova concessão. Pode ser consultado após expiração ou
rotação com a chave corrente permitida. O recibo preserva sua geração original;
a resposta separa a observação corrente. Histórico aplicado não prova que o
direito continua vigente nem que a fonte financeira permanece válida.

## Entrega, resultado incerto e recuperação

Estados da outbox: `pending`, `leased`, `uncertain`, `applied`,
`needs_attention`. O worker explícito processa apenas o registro selecionado,
com claim atômico e token de fencing. Revalida a cadeia financeira e os bytes
antes da rede. Uma lease expirada é colocada em `uncertain`, sem reenvio
automático. Exceção de rede pode ocorrer após commit remoto.

Cada envio manual e consulta de recibo registra primeiro a solicitação humana,
com ator, correlação e identidade do comando, em auditoria durável. Falha dessa
auditoria bloqueia a tentativa antes do claim ou da rede. O registro descreve
uma solicitação; o resultado remoto é registrado separadamente. Falha inesperada
de infraestrutura retorna resultado não confirmado (503), inclusive quando o
consumidor pode ter aplicado a licença antes da falha de persistência local.

`reconcile_receipt` consulta o mesmo comando/hash com nova tentativa assinada.
Só um recibo válido pode encerrar a entrega. Desvio na projeção corrente ou na
fonte financeira preserva o recibo e registra `needs_attention`. Um ACK tardio
não ignora o fencing da lease. `NOT_FOUND` permanece incerto, pois pode concorrer
com uma aplicação em voo.

Após `NOT_FOUND` autenticado, o operador pode pedir `retry_same_command` com
reautenticação. Só uma operação incerta, sem recibo positivo e com toda a prova
original ainda válida pode voltar para `pending`. Comando, licença, hash e
bytes permanecem iguais; os contadores são preservados. A inbox garante um
único efeito mesmo se o primeiro envio ainda estiver em voo. Prova expirada ou
fonte alterada vai para atenção, sem inventar nova evidência ou novo comando.

## Operação e ativação

O painel de billing oferece conferência C01–C03 e console nativo. Listas são
limitadas, escopadas e indicam truncamento. O operador seleciona registros,
informa a referência do contrato e confirma cada mutação por senha. A API não
aceita origem HTTPS, segredo, resultado financeiro ou catálogo arbitrário do
browser. Mensagens e DTOs não incluem dados de pagador ou referências privadas
do PSP. A lista de status é somente leitura e não consulta o gateway/SaaS.

| Configuração | Função | Padrão |
|---|---|---|
| `FMCC_ATENDE_LICENSE_OPERATIONS_ENABLED` | Operações administrativas Command | OFF |
| `FMCC_ATENDEVENDEIA_PAYMENT_READBACK_ENABLED` | Observação GET do PSP | OFF |
| `FMCC_ATENDE_LICENSE_DISPATCH_ENABLED` | Entrega e consulta assinada de recibo | OFF |
| `FMCC_ATENDE_LICENSE_BINDINGS_FILE` | Allowlist privada de destino/chave/escopo Command | Ausente |
| `COMMAND_LICENSE_ENABLED` | Ingresso nativo Atende | OFF |
| `COMMAND_LICENSE_KEYS_FILE` | Registro privado de chaves do consumidor | Ausente |

Nenhum scheduler é instalado e nenhuma dessas configurações reais é criada por
esta entrega de código. O CLI de bindings incluído no consumidor é restrito ao
emulador; cadastro real/IAM/segredos requerem a operação autorizada própria.

## Validação, retorno e sequência

Gates: tipos, lint, build, secrets, protocolo/golden comum, API/RBAC/origem,
renderização, fontes comerciais em PostgreSQL 18, receptor em Firestore real
descartável, regressões existentes e transporte TLS real. O workflow C04 usa
os adapters dos dois repositórios, SHAs fixados e bancos descartáveis. Cobre
entrega única, ACK perdido com reconstrução do dispatcher, revogação, `CONFIRMED`, troca de tenant,
resposta adulterada e retry explícito dos mesmos bytes. PSP permanece sintético.
Contagens/resultados só são atestados pela execução do SHA indicado na PR.

Desativar ingresso/saída ou revogar o binding interrompe novos comandos; não
apaga uma licença já aplicada. Preservar mappings, contratos, recibos, inbox e
auditoria. Reversão de um direito é transição comercial C06, sem restauração
cega ou limpeza de coleções. A migration é aditiva, mas sua eventual execução
operacional exige backup/restore e a correção do rollback com migrations
registrado na PR #206, preparada separadamente na
[PR #237](https://github.com/faabio3131/FM-CONTROL-CENTER/pull/237).
O executável `/opt/fm/bin/deploy-app` exige instalação autorizada no host;
merge/checkout não substitui esse arquivo. Nenhuma migration produtiva foi
executada nesta construção.

As candidatas continuam Draft até gates e revisão do escopo final. Merge na
main Command aciona Contabo e conserva autorização operacional própria. C05,
C06 e certificação integral V1.0 não são encerrados por este perfil C04.
