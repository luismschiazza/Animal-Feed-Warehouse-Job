# Catálogo — edição condicional de produto

Quando duas pessoas abrem o mesmo produto, a segunda a salvar não deve sobrescrever sem aviso os dados mais recentes. A autorização só permite essa proteção para quem já pode editar aquele produto; revisão não é credencial.

1. Ao carregar o formulário, guarde a `revision` da resposta de leitura do produto (item ou lista). É uma string opaca daquele produto, não um timestamp. Produtos sem revisão persistida, inclusive os recém-criados, usam `"legacy"` até a primeira edição; sem backfill nem mudança no documento gravado pela criação.
2. Ao salvar, envie a revisão da leitura junto com os campos editados. Exemplo: `PATCH /api/products/{id}` com `{"expectedRevision":"legacy","priceCents":19990}`. Não envie `revision` no corpo. Continua obrigatório enviar pelo menos um campo do catálogo.
3. `200`: o catálogo e o registro de sucesso confirmaram na mesma transação; use a nova `revision` retornada. `409` com `code: "PRODUCT_STALE_REVISION"`: nenhuma alteração desta tentativa foi aplicada. Preserve o rascunho local, recarregue e mostre o estado atual para a pessoa decidir. Não reenvie automaticamente com a nova revisão. A resposta não contém o produto ou a revisão atual. `400` para revisão inválida; negativas de acesso mantêm o contrato anterior. `503` não informa conflito nem garante rollback (por exemplo, se faltar confirmação do commit); releia antes de decidir qualquer nova tentativa.

O frontend deve distinguir os conflitos pelo campo `code`, não pela mensagem:

- `PRODUCT_STALE_REVISION`: `PATCH` com uma revisão que não é mais atual.
- `PRODUCT_DUPLICATE_SKU`: `POST` com SKU já reservado na organização, inclusive por produto arquivado; não é um conflito de revisão.

Ambos mantêm HTTP `409` e os campos existentes `statusCode`, `message` e `error`. O campo `code` é aditivo; decodificadores estritos devem aceitá-lo sem deixar de lidar com respostas sem `code` de versões anteriores.

**Compatibilidade:** `expectedRevision` é opcional. Clientes existentes continuam usando o mesmo PATCH e não recebem `409` de revisão se omitirem o campo; nesse caso a escrita continua incondicional, com possível sobrescrita. Ainda assim ela avança a revisão e protege quem salvou com a versão anterior. A resposta passa a ter o campo adicional `revision` (valide decodificadores que rejeitam campos desconhecidos). Não há precondição nova no DELETE; o arquivamento avança a revisão e continua impedindo edições posteriores. A regra vale só para escrita pelo serviço de catálogo; o marcador interno de estoque não altera a revisão comercial. Não se usa `If-Match`/ETag neste contrato; uma precondição obrigatória exige decisão de compatibilidade separada.

A comparação ocorre no mesmo update que altera os dados, com filtros de organização/identidade/estado já existentes. O serviço revalida sessão e autorização em cada tentativa da transação e não atualiza a revisão fornecida em retries do driver. Um conflito não emite auditoria de sucesso; a negativa usa a auditoria existente. SKU, unidade, preço em centavos, filtros, paginação e separação de saldo/lote/validade permanecem inalterados. Não há DDL, backfill ou migração.

Antes de ativar clientes condicionais, não misture escritores desta versão com uma versão anterior da API: o binário antigo ou escritor direto pode mudar campos sem trocar o token. Em rollback para um escritor anterior, suspenda a garantia, invalide formulários abertos e combine a recarga antes de reativá-la; a atualização não certifica um rollout.
