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
   - se a subida ou o healthcheck falhar depois da tentativa de iniciar a nova versão, **para o app, restaura o banco** do dump verificado e volta à imagem anterior; se a parada ou a restauração falhar, bloqueia a recuperação automática e exige intervenção;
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

## Correção do rollback de migrations — candidata interna

O defeito registrado após a publicação da PR #206 estava na captura
`out="$(predeploy_dump)"`: o Bash executava a função em um subshell e descartava
a atribuição de `DUMP_FILE`. O dump era criado, mas a restauração posterior
recebia um caminho vazio. Aquela publicação não tinha migrations e não usou
esse caminho de rollback.

A função agora roda no mesmo shell da publicação, com a saída enviada ao log.
Cada etapa do dump verifica seu próprio resultado, inclusive um `pg_restore
--list` que produza saída parcial e termine com erro. A variável só recebe o
caminho depois de verificar arquivo e checksum. Falha de backup interrompe a
execução antes do checkout/build da nova versão.

A recuperação só restaura o banco quando houve tentativa de subir o app novo.
Ela exige confirmação de parada antes de executar a restauração. Backup ausente,
checksum inválido ou falha de restore impede subir a imagem anterior sobre um
banco cuja integridade não foi estabelecida. A subida de recuperação usa
`RUN_MIGRATIONS_ON_STARTUP=false`; o valor anterior é recolocado no `.env` após
a tentativa, inclusive se originalmente era `true`. Isso evita uma segunda
execução de migrations durante a recuperação sem alterar a configuração
persistida ao final. Durante esse override de recuperação, um finalizador de
saída também restaura a flag se o checkout ou o retag da imagem anterior falhar.
Ele preserva o código de erro, registra a interrupção e não reinicia o app.
Falha ao gravar a configuração é registrada e mantém o retorno de erro.

### Evidência interna

`test-deploy-rollback.sh` executa a função real `deploy_main` com repositórios Git
locais descartáveis e comandos Docker, backup e lock sintéticos. Os 16 cenários
cobrem restauração do dump correto, flag original ligada, backup ausente ou
corrompido, falhas de parada/restore/build/dump/listagem, sucesso com e sem
migrations, falhas de checkout/retag durante a recuperação e bloqueio por falha
no backup anterior. O teste verifica também os
SHAs, a quantidade de subidas da versão candidata e a ausência de restore antes
de qualquer tentativa de subida. Não acessa servidor, daemon Docker ou banco real.

```bash
bash -n deploy/contabo/deploy-app
bash deploy/contabo/test-deploy-gate.sh
bash deploy/contabo/test-deploy-app.sh
bash deploy/contabo/test-deploy-rollback.sh
```

O workflow `Contabo Deploy Safety CI` inclui os três testes e ShellCheck nos
entrypoints. Um teste de comandos sintéticos demonstra a sequência e os bloqueios
do script; não certifica a restauração de um banco produtivo.

### Limite operacional

Esta correção não publica nem instala o script. O executável usado pelo SSH é
`/opt/fm/bin/deploy-app`, instalado separadamente de `/opt/fm/command/src` e de
propriedade de `root`. Merge ou checkout do repositório sozinho não atualiza esse
arquivo. Uma futura publicação que inclua migrations depende da instalação
autorizada do artefato revisado e da conferência de sua versão no host.

Em 01/12/2026, a inspeção do ambiente production-contabo confirmou ausência de revisor obrigatório. O workflow volta ao disparo exclusivamente manual, conforme o procedimento acima, com confirmação explícita e SHA obrigatório. O ambiente, a chave restrita, o gate SSH e as configurações remotas permanecem preservados. O disparo manual não equivale a um segundo revisor independente. Não há promessa de ausência
de perda de escritas feitas depois do dump: o restore continua sendo a reposição
do backup anterior. Janela de manutenção, interrupção de escritores, backup e
restauração reais exigem avaliação e autorização operacional próprias.
