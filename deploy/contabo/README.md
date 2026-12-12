# Deploy do Command no servidor Contabo

Caminho de entrega controlado: **nenhum agente recebe acesso ao servidor**. O deploy é um
workflow manual do GitHub que entra por uma chave exclusiva, e essa chave só consegue rodar
`deploy command <sha>`.

## Como funciona

1. O PR é revisado e entra na `main` (merge só por ordem do dono).
2. O dono abre **Actions → Deploy Command to Contabo → Run workflow**, informa o SHA completo (40 caracteres) e digita `DEPLOY_COMMAND` no campo de confirmação. O merge na main não aciona publicação.
3. O ambiente `production-contabo` pede a aprovação do dono antes de o job rodar (enquanto o repositório for público).
4. O job entra por SSH como o usuário `deploy`. O `sshd` executa **apenas** `/opt/fm/bin/deploy-gate` (opção `restrict,command=`), que valida o pedido e chama `deploy-app` como `fmadmin` (regra de `sudo` exata).
5. `deploy-app`:
   - recusa SHA que não esteja na `main`;
   - **migrações novas aditivas** (`drizzle/*.sql` novos, sem DROP/TRUNCATE/DELETE FROM/RENAME/troca de tipo e sem alterar migração antiga) são aplicadas na subida do app (`RUN_MIGRATIONS_ON_STARTUP=true` só durante o deploy), depois de um **dump verificado** (`pg_restore --list` + sha256);
   - migração **destrutiva** ou **alteração de migração existente** é RECUSADA (exit 5): exige aprovação e execução manual;
   - se a subida com migration for tentada e falhar, **preserva o banco atual**, tenta parar o app, registra recuperação obrigatória e não restaura dump nem volta automaticamente à imagem anterior. Se a parada falhar, registra incerteza e exige intervenção imediata. Falhas sem tentativa de migration conservam o rollback de imagem;
   - faz o **backup do banco** antes;
   - constrói a imagem, sobe e espera o healthcheck;
   - falha de build antes da tentativa de subida não restaura o banco; a volta à versão anterior (`fmcc:prev`) e as falhas de recuperação ficam registradas em `/opt/fm/deploy.log`.
6. O workflow confere `GET /api/version` e exige que o commit retornado seja o pedido.

## Instalação (uma vez, no servidor, com `sudo`)

1. No PC do dono, gerar a chave exclusiva (sem passphrase, pois fica como segredo do GitHub) e **apagar o arquivo depois de copiar para o GitHub**.
2. Antes de instalar, conferir que `/opt/fm/command/src`, o Compose, a imagem atual, o contêiner saudável e `/opt/fm/backups/backup-command.sh` existem. O `install.sh` recusa o ambiente se qualquer pré-requisito falhar, **antes** de alterar o Compose. Copiar este diretório para o servidor e rodar: `sudo ./install.sh "ssh-ed25519 AAAA... gh-deploy-command"` (chave **pública**).
3. No GitHub: criar o ambiente `production-contabo` com revisor obrigatório (o dono); variáveis `CONTABO_HOST`, `CONTABO_SSH_KNOWN_HOSTS` e `FMCC_PRODUCTION_BASE_URL`; segredo `CONTABO_DEPLOY_SSH_KEY` (chave **privada**). Obter a chave pública do servidor por `ssh-keyscan -t ed25519 <host>`, mas **comparar sua impressão digital com a chave verificada no console/provedor Contabo** antes de confiá-la. O `ssh-keyscan` sozinho não autentica o servidor.

## Limites assumidos

- Só o app `command`. Outros apps ganham o próprio script, a própria chave e o próprio ambiente.
- Revisor obrigatório em ambiente só existe para repositórios públicos ou em planos pagos; em repositório privado no plano gratuito, a trava passa a ser o disparo manual.
- Nenhum segredo fica neste repositório. O `.env` do servidor nunca é lido pelo workflow.

## INFRA-01 — recuperação de migration sem perda silenciosa de escritas

A auditoria independente de 12/12/2026 identificou que a restauração automática
do dump pré-migration podia apagar pagamentos, webhooks, créditos, outbox e
outras escritas posteriores ao snapshot, porque o escritor permanecia ativo
durante o build e a subida. A correção anterior da captura de DUMP_FILE é
preservada: o dump continua verificado, mas deixa de ser restaurado
automaticamente pelo deploy.

Antes de alterar checkout/configuração de uma publicação com migration, o
script cria o marcador privado `MIGRATION_RECOVERY_REQUIRED` no diretório da
aplicação, com SHA anterior, candidata, referência do dump e flag anterior.
Qualquer publicação subsequente, inclusive do mesmo SHA, recusa enquanto esse
marcador existir. Após tentativa de subida com migration, falha de startup ou
healthcheck mantém o banco, o marcador e a imagem/checkout candidatos; tenta
parar o app e registra explicitamente quando não consegue confirmar a parada.
A configuração persistida de migration no start fica desativada (a flag
original está no marcador); isso não altera um contêiner que ainda esteja ativo.

A recuperação exige revisão autorizada do estado efetivo do banco e das
migrations, inventário das escritas posteriores ao snapshot, reconciliação de
eventos externos, backup atualizado e estratégia compatível de recuperação.
Não apagar o marcador simplesmente para repetir o deploy. Não executar
restore, migration operacional ou rollback de imagem após migration sem
autorização específica e evidência de preservação de dados. O marcador só é
removido automaticamente após publicação saudável registrada ou rollback
saudável anterior à tentativa de subida. Interrupções inesperadas deixam o
marcador bloqueando novas publicações.

### Evidência interna requerida

`test-deploy-rollback.sh` usa Git local descartável e stubs Docker/backup/lock,
incluindo modelo sintético de escritas antes/depois do dump e após startup,
falha de subida/healthcheck, parada incerta, backup ausente/corrompido,
bloqueio de reexecução, flag original ativa e rollback pré-start. Não usa
servidor, daemon Docker, rede de produção ou banco real.

```bash
bash -n deploy/contabo/deploy-app
bash deploy/contabo/test-deploy-gate.sh
bash deploy/contabo/test-deploy-app.sh
bash deploy/contabo/test-deploy-rollback.sh
```

O workflow Contabo Deploy Safety CI valida os scripts, ShellCheck e a trava
manual de publicação. A execução sintética não certifica DR físico.

### Limite operacional

A correção não instala nem publica scripts. O executável SSH real é
`/opt/fm/bin/deploy-app`, instalado separadamente do checkout. Antes de
qualquer publicação com migrations, conferir a versão instalada e realizar
instalação autorizada do artefato revisado. Merge não aciona o workflow manual
de deploy. Em 01/12/2026, a inspeção registrou ausência de revisor obrigatório
no ambiente production-contabo; a confirmação manual e SHA obrigatório são
mantidos. A presença e eficácia de backup/DR, fencing de todos os escritores e
configuração física do host continuam exigindo evidência própria.
