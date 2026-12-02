# C05 — candidato Command/AtendeVendeIA

Base Command a1e2579d2824b094fe2704901373ebc6f21eb08e. Contraparte PR #48: cd234ac736033fe2519fc202974718d1f1fdc240. A C05 adiciona leitura quota.v1, separada dos fatos C08; autoridade permanece Firestore do SaaS. Configuração da fonte usage deve declarar quotaEnabled=true e binding remoto deve permitir health,usage,quota. Sem alterações em bindings de produção nesta execução. Tela operacional usa fonte única, autorização owner/admin e integration:read; erro/ausência não vira zero. CI cross-runtime usa o commit exato da contraparte, TLS real e emulador. Não declarar certificação antes dos resultados e pós-merge. Sem deploy, mudança financeira, C06 ou homologação externa. Política técnica: mês UTC; uma ação lógica por solicitação admitida, tentativas de provedor separadas; capacidade incerta retida. Preço de catálogo não é fatura liquidada.

## Continuidade
Primeira qualificação HTTPS real + Firestore + PostgreSQL do Command (22fc80f) com Atende cd234ac passou no run 46740224774; C04 cross-runtime 46740225083 e F21 46740224784 também passaram nesse HEAD. Atende recebeu correção de segurança websocket-driver 0.8.1 (a950d8c) após publicação dos GHSA em 01/12/2026, e reconciliação limitada de reservas abandonadas (7d99964). Repin explícito do cross-runtime C08/C05 para 7d999640a85d5f1b102798740dcfd20938cb2e6a. Evidência anterior não certifica o novo HEAD. C05 requer CI final dos dois lados, revisão, merge autorizado e pós-merge. Produção segue desativada. Preços reais liquidados, configuração privada, scheduler e bindings produtivos não foram homologados.

## Candidata após typecheck
Atende 744e2a8bb5392bfa5a7676c2c13ce58c6c9a62a9 corrige tipagem do enum e parâmetro de compatibilidade após CI 46740790994 (audit passou; typecheck falhou). Registro de fonte nova possui opt-in explícito C05, sem ativar fonte já existente. Fonte existente exige alteração governada da configuração e binding privado, somente em homologação autorizada. CI final de ambos permanece gate.

## Checkpoint 02/12/2026
Command 772c67d: cinco workflows SUCCESS. Atende 744e2a8: CI 46741202303 falhou na expectativa do array de métricas do teste Firestore, corrigida no SHA 24caea048b1252a96c7da75e1fa9d23330b3fdaa (teste/documentação apenas). Repin para nova CI. C05 não mergeada, não certificada; C06 segue bloqueada.

## Reconciliação isolada — 02/12/2026
Command 72547b0: cinco workflows SUCCESS. Atende 24caea0: CI 46801043815 passou leitura Firestore C08 e falhou em duas reconciliações C05 por contador deliberadamente corrompido de outro teste. Causa operacional corrigida em 671db24d26035f708aab291357242ae3e0e01056: quarentena durável por operação, preservação de contador, continuidade dos tenants íntegros, alerta persistente e exit não zero, sem reclassificar falha de infraestrutura como corrupção. Novo teste de regressão específico. Repin e CI integral exigidos; sem merge ou deploy.
