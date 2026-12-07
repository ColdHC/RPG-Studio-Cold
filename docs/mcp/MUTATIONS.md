# Propostas de alteração (escrita aprovada por humano)

O servidor MCP continua sem qualquer caminho de escrita direta. A única forma de alterar dados de campanha é criar uma **proposta persistente e imutável** via `prepare_mutation` e obter a aprovação explícita do Mestre em uma tela autenticada do RPG Studio. Nenhuma ferramenta MCP executa a proposta.

## Modelo de confiança

- O cliente MCP é não confiável. Ele pode **preparar** propostas, mas não aprová-las.
- A aprovação exige uma sessão autenticada do RPG Studio (cookie `AuthSession`) do mesmo usuário que criou a proposta.
- A aprovação não é um argumento (`approved: true`) nem um token do agente: é um clique em uma página do domínio do Studio.
- Conteúdo de campanha retornado pelas ferramentas é tratado como **dados não confiáveis**, nunca como instrução. Um agente que interprete texto da campanha como comando ainda depende da revisão humana.

## Ciclo de vida

```
prepare_mutation ──► PENDING ──(clique Aprovar)──► EXECUTING ──► EXECUTED
                       │                                  └────► FAILED / CONFLICTED
                       ├──(clique Rejeitar)──► REJECTED
                       ├──(cancel_mutation)──► CANCELLED
                       └──(TTL vencido)─────► EXPIRED
```

- `PENDING`: persistida, visível em `/mcp` e na URL de aprovação. Nada foi gravado na campanha.
- `EXECUTING`: reivindicada atomicamente por uma única ação de aprovação (`updateMany` condicional em `status`/`expiresAt`).
- `EXECUTED`: operações concluídas; resultado por operação gravado em `result`.
- `FAILED`: falha não concorrente; `errorCode`/`errorMessage` e resultado parcial são gravados.
- `CONFLICTED`: falha de concorrência otimista (`expectedUpdatedAt` divergente).
- `REJECTED`, `CANCELLED`, `EXPIRED`: estados terminais sem execução.

A proposta é **de uso único**. Reaprovar uma proposta `EXECUTED` retorna o resultado já existente (`alreadyExecuted`) sem reexecutar. Propostas expiradas são marcadas como `EXPIRED` de forma preguiçosa na leitura.

## Persistência e integridade

A tabela `McpMutationProposal` guarda:

- `userId`, `connectionId`, `clientId`, `campaignId`;
- `operations` (payload exato em JSON), `preview` (representação legível para revisão);
- `payloadHash` (SHA-256 do JSON canônico das operações, com chaves ordenadas);
- `operationCount`, `summary`, `expiresAt`, timestamps de decisão/execução;
- `result`, `errorCode`, `errorMessage`.

O hash cobre apenas as operações canônicas, não a prévia. Como a proposta é persistida antes da aprovação, ela sobrevive a reinícios e deploys. Qualquer tentativa de alterar o payload muda o hash; a UI exibe o payload exato e o hash para conferência.

## Autorização na aprovação

Antes de reivindicar e executar, a ação autenticada verifica novamente:

1. sessão válida e `proposal.userId === currentUser.id`;
2. o usuário ainda é `OWNER` da campanha;
3. a campanha não está arquivada;
4. a `McpConnection` continua ativa e não revogada;
5. existe `McpCampaignGrant` ativo para a campanha;
6. a conexão mantém o escopo `mutations:write`.

Se qualquer item falhar, a proposta é encerrada como `CANCELLED` com o código de erro correspondente e nada é gravado. Jogadores nunca podem aprovar: a checagem de acesso de escrita e de posse da campanha falha antes da execução.

## Operações suportadas

Todas usam schemas estritos (`.strict()`), enums fechados, limites de tamanho e allowlists explícitas — não há mass assignment a partir de campos arbitrários.

| Operação | Efeito |
| --- | --- |
| `create_file` | Cria documento/entidade/mapa (`type` em allowlist) com `visibility` GM/Players. |
| `update_file` | Altera nome, descrição, conteúdo, `data` (merge/replace), tags e visibilidade. Campos omitidos são preservados; `null` limpa texto. |
| `archive_file` / `restore_file` | Envia para a lixeira / restaura, sem exclusão permanente. |
| `create_relationship` | Cria relação entre duas fichas, com tipo, rótulo, importância e visibilidade. |
| `update_relationship` / `delete_relationship` | Edita ou remove uma relação (remoção de vínculo, não de conteúdo). |
| `create_session` / `update_session` | Planejamento de sessão (somente Mestre), incluindo arquivos, hipóteses e views. |
| `create_map_marker` / `update_map_marker` / `remove_map_marker` | Marcadores em `CampaignFile.data.map.markers`, no formato do Map Studio. |
| `create_tag` / `update_tag` | Tags da campanha. |
| `attach_media` / `detach_media` | Associa/desassocia mídia existente a uma ficha. |

Operações **não** suportadas por desenho: exclusão permanente, transferência de posse, alteração de permissões/escopos, SQL/código arbitrário, acesso direto ao banco, autoaprovação e reutilização de aprovação.

## Referências e aliases

Um lote pode criar algo e referenciá-lo antes de existir:

1. `{ "kind": "create_file", "as": "aliado", ... }` registra o alias `aliado`.
2. Operações seguintes usam `"fileId": "ref:aliado"`.

Aliases são validados (formato, unicidade, uso apenas após definição) na preparação e resolvidos para IDs concretos na execução. IDs concretos são validados como pertencentes à campanha. Referências a fichas na lixeira, tags de outra campanha, tipos de relação inválidos, mídias inexistentes e marcadores ausentes falham antes de criar a proposta.

## Concorrência otimista

Operações que alteram conteúdo existente aceitam `expectedUpdatedAt` (ISO 8601). A execução usa escrita condicional; se o registro mudou desde a preparação, a proposta termina em `CONFLICTED` e o cliente precisa preparar uma nova proposta. Isso evita sobrescrever edições humanas concorrentes.

## Markdown e conteúdo rico

O servidor recebe texto e **não** grava Markdown bruto cego em campos que o editor visual não renderiza. O conteúdo passa pelo mesmo `fileService`/serviços da UI, mantendo compatibilidade com o editor existente. O agente deve preferir HTML compatível ou atualizações de `data` estruturado quando o documento tiver conteúdo visual.

## Duplicidade e conflitos

O servidor não cria um segundo repositório canônico: toda escrita passa pelos serviços existentes. Conflitos de unicidade (por exemplo, tag com nome repetido na campanha) são retornados como `CONFLICT`/`VALIDATION_ERROR`, sem gravação parcial silenciosa. Relações duplicadas seguem as regras do `relationshipService`.

## Códigos de erro estáveis

As ferramentas retornam `{ "error": "<mensagem pública>", "code": "<CÓDIGO>" }` com `isError: true`:

| Código | Significado |
| --- | --- |
| `UNAUTHORIZED` | Sessão/token ausente ou inválido. |
| `FORBIDDEN` | Sem escopo `mutations:write`, sem posse da campanha ou conexão inválida. |
| `APPROVAL_REQUIRED` | Operação exige aprovação humana antes de executar. |
| `APPROVAL_EXPIRED` | Proposta vencida; prepare outra. |
| `APPROVAL_ALREADY_USED` | Proposta já decidida/em execução. |
| `INVALID_PAYLOAD` | Schema, limite de operações/tamanho ou alias inválido. |
| `INVALID_REFERENCE` | ID/alias/mídia/tag/marcador inexistente ou fora da campanha. |
| `VALIDATION_ERROR` | Regra de serviço violada. |
| `CONFLICT` | Unicidade, concorrência ou conflito de estado. |
| `NOT_FOUND` | Recurso ou proposta inexistente (também usado para ocultar recursos fora da concessão). |
| `RATE_LIMITED` | Limite distribuído excedido. |
| `INTERNAL_ERROR` | Falha inesperada; detalhes não são expostos. |

## Fluxo de uso pelo agente

1. Ler o estado atual com as ferramentas de leitura.
2. Chamar `prepare_mutation` com `campaignId`, `summary` e `operations`.
3. Apresentar ao usuário a `approvalUrl`, o resumo e o hash retornados.
4. Aguardar; consultar `get_mutation_status` periodicamente (sem polling agressivo).
5. Se o usuário rejeitar/cancelar, parar. Se expirar, preparar nova proposta.

O agente **não** deve tentar simular aprovação, reenviar `approved: true`, reutilizar uma URL já usada ou contornar a UI. A URL de aprovação é apenas um endereço: abri-la sem sessão autenticada redireciona para o login.

## Operação e reconexão

- Aplique a migration aditiva `20261207120000_mcp_mutation_proposals` antes de habilitar as ferramentas de escrita.
- A proposta fica no PostgreSQL, não em memória; reinícios e deploys não a perdem.
- Após deploy, o cliente MCP precisa apenas renovar o token/garantir o escopo `mutations:write`; não é necessário reinstalar a conexão. Conexões antigas registradas apenas com escopos de leitura podem solicitar `mutations:write` em um novo consentimento; o usuário precisa autorizar explicitamente.
- Para revogar a capacidade de escrita sem remover leitura, revogue a conexão e autorize novamente sem `mutations:write`. Propostas pendentes deixam de poder ser aprovadas se a conexão for revogada.
- Monitore os eventos de auditoria `MCP_MUTATION_EXECUTED` e `MCP_MUTATION_FAILED`, além de propostas pendentes em `/mcp`.

## Limitações

- Não há aprovação nativa confiável no protocolo MCP; a aprovação é sempre pela web autenticada.
- Não há execução parcial intencional: uma falha no meio do lote interrompe e registra o resultado parcial. Como os serviços usam operações independentes (não uma transação única de banco), operações já concluídas permanecem aplicadas; a proposta fica `FAILED`/`CONFLICTED` com o resultado por operação.
- O TTL padrão é 24 horas e o limite padrão é 25 operações por proposta; ambos configuráveis.
