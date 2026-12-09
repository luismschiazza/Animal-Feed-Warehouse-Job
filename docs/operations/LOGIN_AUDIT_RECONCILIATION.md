# Login: reconciliar a auditoria final após interrupção

A admissão (`SESSION_ADMISSION`, `allowed/service`) e a sessão são gravadas na mesma transação. No login comum, o recibo de admissão novo contém `loginFinalAuditExpected: true`. Depois do commit e da verificação da sessão, o serviço exige o recibo final separado (`LOGIN`, `allowed/auth`, `w: majority`, `j: true`) **antes de devolver credenciais**. Nem esse recibo prova entrega de tokens, status HTTP ou autorização atual. Uma admissão pode existir sem ele, por exemplo se o processo morrer antes do envio, se houver falha de auditoria ou se a verificação pós-commit não permitir concluir o login.

`shutdown_incomplete` é log operacional do Nest, emitido no fim da espera de 60 s se restou trabalho. Só sobrevive se capturado por um coletor externo; não contém IDs ou estados por operação e pode nunca ser emitido sob `SIGKILL`. Saída graciosa, cutoff e interrupção forçada não são cancelamento do Mongo nem prova de rollback. Uma escrita em voo pode se tornar visível mais tarde, mesmo sem ACK e depois da saída do processo.

## Consulta exata de operador

Escolha um recibo de admissão pelo export/fluxo de leitura de auditoria **com autoridade** ou a partir do `X-Request-Id` já obtido e da evidência de escopo exato. Não escaneie outros tenants. Execute `npm run audit:login-reconcile` com estas variáveis **somente no processo operador**, não em linha de comando compartilhada, logs ou `.env` da aplicação:

- `AUDIT_MONGO_URL`: conexão explícita da base aprovada, com credencial somente de leitura na coleção `security_audit_events`. Sem fallback para `MONGO_URL` ou dotenv.
- `AUDIT_ACTOR_ID`: ID da conta; `AUDIT_REQUEST_ID`: UUIDv4 original (o servidor pode ter persistido o ID sem o cliente o ter recebido).
- `AUDIT_SCOPE=organization` mais `AUDIT_SCOPE_ID` da organização verificada; ou `AUDIT_SCOPE=personal` **sem** `AUDIT_SCOPE_ID`.

CLI de operador confiável, não endpoint nem autorização multi-tenant por credencial compartilhada. A consulta filtra antes de projetar, usa `primary/majority`, o índice de `requestId` existente e não imprime IDs, claims, payloads ou URIs. Ela exige admissão marcada e correlação por ator, organização/escopo pessoal, request, sessão e vínculo. Interprete o status apenas se o comando sair com código zero:

- `final_confirmed`: o recibo correlato está visível. Não reconstituir token nem reenviar login com base nisso.
- `final_unconfirmed_now`: existe admissão inequívoca e o recibo final exato não foi encontrado nessa leitura. Repetir leitura na janela operacional aprovada; nunca transformar ausência temporária em prova de perda ou desfazer a sessão por inferência.
- `admission_not_identified`: não há admissão marcada inequívoca nesse escopo/request. Legado e reposição não são classificados; não fazer backfill nem inferir a partir de um `LOGIN` isolado.
- `ambiguous`: duplicidade, vínculo/identificador inválido ou correlação divergente. Preservar e escalar; não escolher um recibo arbitrariamente.

Sem replay, DDL, regravação ou geração de um `LOGIN allowed` tardio por esse comando. Se o caso exigir revogar, conferir a sessão exata e o recibo pelo procedimento autorizado de revogação. Relatório automático em lote ou outbox durável para uma nova classe de evento exige decisão separada de produto/segurança sobre contrato, acesso, retenção e idempotência. O fluxo de reposição permanece independente.
