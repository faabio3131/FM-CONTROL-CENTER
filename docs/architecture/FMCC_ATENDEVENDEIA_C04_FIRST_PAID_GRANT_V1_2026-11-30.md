# C04 — histórico do perfil de primeira concessão paga

A implementação publicada em
[`09a7f756`](https://github.com/faabio3131/FM-CONTROL-CENTER/commit/09a7f75677a5d133be99890c469fb1bdca88aac2)
foi consolidada na [C04 completa aprovada](FMCC_ATENDEVENDEIA_C04_NATIVE_LICENSE_2026-11-30.md).
Seu commit permanece ancestral da candidata, e o diagnóstico C01–C03 continua
somente leitura. Há um único console e um único dispatcher de licença ativos.

O primeiro contrato possuía outro escopo, prova financeira, ACK e persistência.
Ele não é aceito como alias do contrato final. Seu vetor é preservado apenas em
`tests/fixtures/command-license-v1/superseded-first-paid.json` para rejeição explícita.

A migração 0027 publicada é preservada. A migração 0028 cria o domínio completo
sem reescrever a migração anterior e recusa dados antigos que exijam reconciliação.
Nenhuma migração ou licença produtiva foi executada por esta consolidação.

A referência operacional e a matriz de validação estão no documento completo.
As flags e os comandos deste documento histórico não constituem outra via de ativação.
