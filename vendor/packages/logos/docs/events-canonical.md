# Eventos canônicos (envelope do kernel)

O formato do envelope vive no kernel, definido uma só vez — em
`src/kernel/event-envelope.ts`. Os eventos de domínio vivem nos pacotes:
cada pacote declara o que emite e o que assina no manifesto
(`provides.events`, com o payload em `provides.eventSchemas`), e o kernel
monta o catálogo do perfil no boot a partir dos pacotes instalados,
selando-o depois da fiação. Até a migração da Fase 3, os três módulos
duplicados da Fase 1 (`tasks: lib/contract.js`,
`calendar: lib/integration-envelope.js`, `flows: lib/event-contract.js`)
continuam valendo e são compatíveis campo a campo com este módulo. Ver a
issue [ThinkIac/ThinkIac#81](https://github.com/ThinkIac/ThinkIac/issues/81).

## Envelope

```json
{
  "id": "evt_…",
  "name": "tasks:task.created",
  "version": 1,
  "occurredAt": "2026-12-05T18:00:00-03:00",
  "source": { "package": "tasks", "entityId": "task_123" },
  "actor": { "type": "user | flow | system", "id": "…" },
  "correlationId": "corr_…",
  "idempotencyKey": "tasks:task_123:created:1",
  "data": { "taskId": "task_123", "title": "…", "...": "…" },
  "changedFields": ["title", "dueAt"]
}
```

- `version` só sobe em mudança incompatível; consumidores ignoram campos desconhecidos.
- `occurredAt` é sempre ISO 8601 **com fuso** (`Z` ou `±HH:MM`).
- `id` começa com `evt_`, `correlationId` com `corr_` — a mesma `correlationId`
  viaja por toda a cadeia de causalidade (tarefa ↔ evento de calendário, por exemplo).
- `changedFields` só existe em `*.updated`, no topo **e** em `data` (ver abaixo).
- O envelope não é congelado: o bus entrega o payload por referência.
  Consumidores devem tratá-lo como somente-leitura.

## Catálogo do perfil (dinâmico)

O kernel não define eventos de domínio — não há lista de eventos no
kernel. O catálogo do perfil é montado no boot:

1. Antes da fiação, o `bootstrap()` registra os `provides.events` de todos
   os pacotes instalados (`EventCatalog.registerContract`, via
   `registerPackageEvents`). O payload mínimo de cada evento vem do
   `payloadSchema.required` do `eventSchemas` do pacote; sem schema
   declarado, a entrada existe mas a validação cobre só a estrutura do
   envelope — os pacotes precisam declarar `eventSchemas` para a validação
   estrita de payload.
2. Na fiação, `validatePackageContract` valida as assinaturas contra esse
   catálogo: assinar um evento que nenhum pacote instalado emite nega o
   pacote (`denied_contract`).
3. Depois da fiação, o catálogo é selado (`sealEventCatalog`). Registrar
   depois do selo lança; um pacote instalado depois do boot entra por
   `addContractToCatalog`, que constrói um novo catálogo selado sem mutar
   o anterior.

Um perfil sem Calendar não tem `calendar:event.*` — assinar vira evento
desconhecido. Um pacote novo registra os seus sem mudar o kernel: basta
declarar `provides.events` (+ `eventSchemas`) no manifesto. O namespace
`logos:` é reservado ao kernel: nenhum pacote pode declarar nele. Para
testes e usos avulsos fora do boot, `registerDomainEvents` registra
eventos no catálogo corrente e `buildEventCatalogFromContracts` monta um
catálogo selado a partir de contratos.

Quando Tasks, Calendar e Flows estão instalados, o catálogo tem os 8
eventos da Fase 1 (o exemplo que os testes provam):

| Evento | `data` mínimo | Legado |
| --- | --- | --- |
| `tasks:task.created` | `taskId`, `title`, `status`, `dueAt`, `assigneeId`, `projectId` | `tasks:created` |
| `tasks:task.updated` | `taskId`, `changedFields`, `previous`, `current` | `tasks:updated` |
| `tasks:task.completed` | `taskId`, `title`, `completedAt`, `completedBy` | `tasks:completed` |
| `tasks:task.deleted` | `taskId`, `title` | `tasks:deleted` |
| `calendar:event.created` | `eventId`, `title`, `startsAt`, `endsAt`, `attendeeIds`, `sourceTaskId?` | `calendar:created` |
| `calendar:event.updated` | `eventId`, `changedFields`, `previous`, `current` | `calendar:updated` |
| `calendar:event.deleted` | `eventId`, `title` | `calendar:deleted` |
| `flows:execution.failed` | `flowId`, `executionId`, `error`, `correlationId` | — (nasceu canônico) |

Convenção de nomes: `<pacote>:<entidade>.<ação>`. O `::` duplo não é
sintaxe de evento do Lógos — ele pertence às chamadas tipadas `$()`
(`<pacote>::<ação>:<nome>`), que seguem com a política própria
(`eventCallAllowed`).

## `changedFields`: nos dois lugares, por compatibilidade

A especificação mostra `changedFields` no topo do envelope; os três pacotes
da Fase 1 o colocam em `data` (`data.changedFields`, com `data.previous` e
`data.current` restritos ao que mudou). O kernel emite nos **dois** lugares
— o topo espelha `data.changedFields` — e a validação aceita os dois, para
não rejeitar envelopes já emitidos pelos pacotes. `previous`/`current` ficam
só em `data`. Na Fase 3, quando os pacotes consumirem o contrato do kernel,
a duplicação pode ser revista; até lá, os dois lugares têm o mesmo conteúdo.

`changedFields` é obrigatório em todo `*.updated`, e um `updated` sem
mudança no modelo compartilhado **não é emitido** (`buildCanonicalEvent`
lança quando `before`/`after` não diferem — o emissor decide não chamar o
builder nesse caso, como o Tasks já faz).

## `idempotencyKey`

Formato padrão: `<pacote>:<entityId>:<ação>:<versão>`. Duas variações,
ambas genéricas (nenhuma conhece um evento por nome):

- `*.updated` aceita um fingerprint de conteúdo (`...:updated:1:<hash12>`,
  formato do Calendar): sem ele, dois updates diferentes do mesmo evento
  seriam indistinguíveis de uma reentrega.
- Uma entrada de catálogo pode declarar `idempotencyTemplate` (ex.:
  `{package}:{data.flowId}:{action}:{data.executionId}`), para eventos
  por execução. Sem o template, duas execuções do mesmo flow colidiriam
  na mesma chave; com ele, cada execução tem a sua. O template é declarado
  pelo pacote emissor — no manifesto, ele é derivado do schema quando o
  payload carrega `executionId`.

## `actor` e anti-loop

`actor.type` canônico é `user | flow | system`. `agent` é aceito por
compatibilidade (o Flows o usa). Quando o runtime não informa quem disparou
a ação, o padrão é `{ type: 'user', id: 'user' }` (Tasks); um registro criado
por automação guarda `originFlowId` e sai com `actor.type: 'flow'`.

Anti-loop: um evento emitido por um flow nunca volta para o mesmo flow. O
kernel oferece o predicado `shouldDeliverToFlow(envelope, flowId)` — que
checa `actor` **e** `data.originFlowId` — e o filtro
`matchesChangedFields(envelope, campos)` para gatilhos que só reagem quando
um campo de interesse mudou. A decisão vive no consumidor: o Flows já
implementa as duas regras em `shouldDeliver` e passará a usar os predicados
do kernel na Fase 3. O bus não filtra por flow na emissão — ele não sabe a
qual flow pertence cada assinante.

## Dedupe

A reentrega do mesmo evento tem a mesma `idempotencyKey` e não pode duplicar
efeitos no consumidor. O kernel oferece `EventDedupe` (conjunto limitado,
FIFO) para o lado consumidor — o Flows já dedupa no histórico de runs e o
Calendar, no modelo `IntegrationInbox`. `EventBus.emitDual` só dedupa quando
o chamador passa um `EventDedupe` explicitamente: um fato genuinamente
repetido (ex.: concluir a mesma tarefa duas vezes) tem a mesma chave que
uma reentrega, e dedupar na emissão o descartaria.

## Emissão dupla

`EventBus.emitDual(legado, envelope, payloadLegado, ctx)` emite o fato
duas vezes, nesta ordem: primeiro o nome legado com o payload plano
original, depois o nome canônico com o envelope. O envelope é validado
antes de qualquer emissão; um envelope inválido lança sem emitir nada, e um
par legado/canônico trocado também lança. `legacy` pode ser `null` para
eventos sem legado (`flows:execution.failed`).

Os pacotes continuam emitindo por conta própria na Fase 1; a migração para
`emitDual` é a Fase 3. Settings existentes continuam valendo — por exemplo,
`emitEvents` do Tasks desliga apenas os eventos de contrato, não os legados.

## `$` em deny por padrão

Com lista `$`, o pacote só alcança o próprio namespace e os nomes exatos
declarados — em `$` ou no manifesto (`emits` = `provides.events`,
`subscribes` = `permissions.events.subscribe`, e assim por diante). Sem `$`,
valem os legados: nada muda. `"$": "*"` remove a restrição. Eventos do
kernel (`logos:*`) são exceção.

A lista `$` é o interruptor; o conteúdo dela continua valendo para as
chamadas `$()` (`eventCallAllowed`). A negação do `$` é um piso: nenhuma
aprovação da governança de entrega pode superá-la. Ela cobre o
publicador/assinante direto; chamadores delegados a montante seguem a
checagem de grants do manifesto (bypass por delegação é critério de aceite
da Fase 4, não desta).

## Manifesto validado no boot

Os `provides.events` de um pacote SÃO as declarações que montam o
catálogo: declarar um evento novo no próprio namespace é válido, não erro.
`validatePackageContract` nega o pacote (`denied_contract`) quando o
manifesto declara `emits` fora do próprio namespace (ou no namespace
`logos:`, reservado ao kernel) ou assina um evento canônico que nenhum
pacote instalado emite. Nomes legados não são validados — depreciados, não
removidos. A remoção de um nome legado só acontece quando o catálogo
mostrar zero assinantes ativos nele.

## Limitações conhecidas (Fase 1)

- O tipo de evento é o módulo TypeScript do kernel. A forma LogosType
  (`.type`) do mesmo contrato é trabalho da Fase 0: o compilador ainda está
  fixado a um commit, sem versão publicada, e o boot ainda não carrega tipos
  `.type` do próprio kernel. A interface `CanonicalEventEnvelope` é o
  contrato que o `.type` deverá espelhar.
- A governança completa (aprovação uma vez/sempre, recibo v3, tela no Shell)
  é a Fase 2, fora deste PR. Eventos `logos:*` seguem isentos, como hoje.
- Os pacotes ainda emitem com os módulos duplicados da Fase 1; a migração
  para o contrato do kernel (e a remoção das cópias) é a Fase 3. Na Fase 3,
  cada pacote precisa declarar `provides.events` (+ `eventSchemas`) no
  manifesto: sem a declaração, os eventos dele não entram no catálogo do
  perfil. Os adaptadores da Fase 3 que leem `CANONICAL_EVENT_CATALOG`
  (removido — era o catálogo fixo do kernel) passam a ler
  `getEventCatalog().entries()`.
- Sem `eventSchemas` declarado, a entrada do evento existe no catálogo mas
  a validação do envelope cobre só a estrutura — a validação estrita de
  payload (`data` obrigatório) depende do schema no manifesto.
- `actor.id` padrão diverge entre pacotes (`'user'` no Tasks, `'unknown'`
  no Calendar); o kernel padroniza `'user'` e preserva qualquer `actor`
  informado.
