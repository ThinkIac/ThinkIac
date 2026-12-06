# Governança de eventos — aprovar uma vez ou sempre (Fase 2, #81)

Nenhum pacote instalado recebe evento de outro pacote sem aprovação do dono
— dada na instalação, na primeira entrega ou nunca. A governança vem ligada
por padrão no perfil ThinkIac; desligar é decisão explícita, restrita a
perfis nomeados e visíveis de dev/teste.

## Os dois momentos de aprovação

### Na instalação — em bloco

Antes de instalar, o dono aprova o manifesto de eventos do pacote: o que ele
emite, o que ele assina e quais tools pode chamar.

```ts
container.eventGovernance.approveInstall(
  { package: 'tasks', emits: ['tasks:task.created'], subscribes: ['calendar:event.created'], tools: ['calendar.create'] },
  { grantedBy: 'joao', executionIdentity: 'sha256:<hash-da-geracao-instalada>' },
);
```

A aprovação é amarrada ao hash do manifesto (`manifestHash`, calculado do
conteúdo quando omitido) e à identidade da execução apresentada pelo
instalador. Entregas cobertas pelo manifesto aprovado não pedem prompt em
runtime. **Um pacote que muda o manifesto volta para aprovação**: a
aprovação antiga é revogada, e recibos amarrados ao hash antigo deixam de
valer (`isManifestApproved(pkg, hash)` diz se a instalação continua
aprovada; `revokePackage(pkg)` revoga recibos e manifesto de uma vez).

### Na primeira entrega — no detalhe

Só aparece prompt quando surge um evento novo ou um par origem→destino
novo. São exatamente quatro opções, sem ambiguidade:

1. Negar
2. Aprovar uma vez
3. Aprovar sempre para este pacote
4. Aprovar sempre para este par origem→destino

O escopo sugerido é o **par origem→destino** — mais estreito que o pacote
inteiro, menos repetitivo que evento a evento. O prompt recebe
`{ ...request, suggestedScope: 'pair', verified }`, para a UI desabilitar
as opções "sempre" quando a origem não é verificável (ver abaixo).

## Recibo v3: o "sempre" persistente e revogável

```json
{
  "receiptVersion": 3,
  "scope": "once | package | pair",
  "event": "tasks:task.created",
  "sourcePackage": "tasks",
  "targetPackage": "calendar",
  "operation": "subscribe",
  "executionIdentity": "sha256:…",
  "grantedBy": "joao",
  "grantedAt": "2026-12-05T…",
  "revokedAt": null
}
```

Recibos ficam em `<workspace>/.logos/event-governance/receipts.json`
(modo 0600), assinados com Ed25519 (chave do host em `signing-key.pem`).
Regras de reuso, avaliadas em `authorize()` antes de qualquer prompt:

| Escopo | Vale para |
| --- | --- |
| `once` | Nada além da entrega que o criou (só registro histórico). |
| `pair` | Mesmo evento + origem + destino + operação. |
| `package` | Qualquer evento da mesma origem + destino + operação. |

Em todos os casos reutilizáveis: mesma identidade de execução, o mesmo hash
de manifesto (obrigatório: um recibo reutilizável sem `manifestHash` nunca
autoriza entrega nova — nem um recibo persistido antes desta exigência) e
mesma cadeia de delegação (quando a entrega é delegada). Recibos v1/v2 nunca
autorizam entregas novas. Mudança de manifesto, nova geração de execução ou
novo par invalidam o recibo — e a próxima entrega pede aprovação de novo.

### Origem unverified nunca recebe "sempre"

Para uma aprovação valer para entregas futuras, ela precisa estar amarrada
ao que realmente vai executar — não apenas ao manifesto. Enquanto o
carregador não apresentar uma identidade verificável da geração em execução,
a origem é registrada como `unverified`, e uma escolha `package`/`pair`
nesse caso sai com escopo efetivo `once`. O rebaixamento é auditado
explicitamente (`requestedScope` + `reason: 'unverified-source'`), nunca
silencioso. O carregador apresenta identidades via
`registerExecutionIdentity(pacote, identidade, manifestHash)` (ou via a
opção `resolveExecutionIdentity`); `approve()` direto com escopo
`package`/`pair` e origem unverified lança
`TypeError: Reusable approval requires a verified executable generation`.
`approve()` direto com escopo `package`/`pair` e sem `manifestHash` também
lança (`TypeError: Reusable approval requires a manifest hash`): sem o hash,
o "sempre" não pode ser amarrado ao que foi aprovado. No prompt, uma origem
verificada sem manifesto conhecido degrada para `once` com auditoria
(`requestedScope` + `reason: 'missing-manifest-hash'`), como na origem
unverified — o prompt nunca lança. Recibos `once` nunca exigem manifesto,
porque nunca autorizam entregas novas.
A escolha legada `flow` (pré-Fase 2) continua valendo só para a entrega
corrente.

## Tela de aprovações no Shell

O Shell (pacote `shell`, repositório próprio) consome a API do kernel; esta
fase entrega o backend e o contrato da tela:

- `listApprovals()` — o que foi aprovado: `receiptId`, `scope`, `event`,
  `sourcePackage`, `targetPackage`, `operation`, `executionIdentity`,
  `grantedBy`, `grantedAt`, `revokedAt`, `active`. Sem payload.
- `revoke(receiptId, revokedBy?)` — revoga com efeito imediato nas
  próximas entregas: `authorize()` consulta o mapa de recibos a cada
  entrega, então não há cache para expirar.
- `listManifestApprovals()` — aprovações de manifesto por pacote.
- Auditoria sem payload em `audit.jsonl`: `grant`, reuso de recibo
  (`receipt-reuse`), reuso de aprovação de instalação (`manifest-reuse`),
  negação (`decision` com `choice: 'deny'`) e revogação (`revoked`) — só
  hashes e metadados, nunca o conteúdo do evento.

## Perfil: ligada por padrão, exceção só para `logos:*`

`resolveEventGovernanceOptions({ profile, eventGovernance })`, aplicado
pelo `Container`:

| Perfil | Governança |
| --- | --- |
| `thinkiac` (padrão) ou `default` | Ligada. `enabled: false` é ignorado e marcado como `governanceForcedOn`. |
| `dev` ou `test` | Desligada — decisão visível no perfil ativo (`eventGovernance.profile`). |
| outro nome | Erro: perfil desconhecido nunca desliga nada silenciosamente. |

Não existe flag silenciosa por pacote para desligar. `profiles/default.json`
declara `"eventGovernance": { "enabled": true, "profile": "thinkiac" }`.

A única exceção à governança são os eventos do próprio kernel (`logos:*`),
que nunca pedem prompt.

## Cobertura

Entregas publish/subscribe (`emit`, `pipeline`, `veto`), chamadas
`requestResponse` (`request`) e entregas via `before`/`after`/`transform`
(`extension-before`, `extension-transform`, `extension-after`) passam por
`EventBus.permits()` → `EventGovernance.authorize()` com a operação própria.
Aprovações de manifesto **não** cobrem fases de extensão: transformar uma
resposta tipada pede recibo, grant ou prompt.

Delegação: um flow agindo em nome de um pacote não herda aprovação que o
pacote não tem — o bus checa a origem direta e cada chamador delegado a
montante, e um recibo direto nunca cobre entrega delegada (recibos v3
amarram a cadeia de delegação via `delegationHash`).

## Autoridade estrita: os dois portões precisam passar

A governança não é o único portão. Antes dela, o bus aplica a autoridade do
manifesto (`AccessController.enforce` em `EventBus.enforce`, para o chamador
e para cada chamador delegado a montante): um pacote em modo `strict` ou
`isolated` só entrega o evento que declarou em
`runtime.permissions.events.<operação>`. Uma negação do manifesto veta a
entrega mesmo com recibo "sempre" ou aprovação de instalação — o erro é
`AUTHORITY_DENIED`, lançado antes de qualquer prompt da governança, então um
veto nunca pede aprovação para se resolver.

O veto é rastreável, não silencioso: a decisão negada (chamador, evento,
operação, modo do manifesto e motivo, sem payload) fica registrada no
relatório de autoridade — `container.authority.report(pacote).operations` e
`.violations`. A lista `$` continua sendo o piso aplicado antes: uma negação
de `$` também não pode ser superada por nenhuma aprovação. Ver
[authority.md](authority.md) e o teste em
`tests/event-governance-phase2.test.ts` ("autoridade estrita veta com
governança ligada").

## Limitações conhecidas (Fase 2)

- O bus em processo ainda marca a origem como `unverified` por padrão: a
  identidade verificável da geração só existe quando o carregador (ou o
  instalador, via `approveInstall`/`registerExecutionIdentity`) a apresenta.
  Até lá, o prompt "sempre" em runtime degrada para `once` com registro em
  auditoria, e o "sempre" durável vem da aprovação de instalação.
- A tela do Shell é o backend + contrato desta fase; a UI vive no
  repositório do `shell` e não está neste PR.
- A aprovação de instalação cobre `emit`/`pipeline`/`veto`/`request`, não
  as fases de extensão (ver Cobertura).
- A migração dos pacotes para o contrato do kernel (remoção dos módulos
  duplicados da Fase 1) é a Fase 3; o bypass por delegação, por mudança de
  manifesto e por origem unverified tem suíte de aceite na Fase 4.
