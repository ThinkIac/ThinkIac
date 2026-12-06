# Expansões de autoridade pendentes

Quando o manifesto em disco de um pacote alarga a autoridade face ao
contrato ativo (ex. `provides.events: minimous:*` novos), o estabilizador
barra o `runtime_commit` no check `authority:expansion` e exige uma
aprovação hash-bound prévia (`AccessController.approveExpansion`, de uso
único, só em memória). Até aqui não havia nenhuma forma de *descobrir* que
uma expansão está pendente nem de a aprovar fora do processo do host.

## Descoberta por recálculo (sem estado novo)

Não há fila nem registo de "expansões à espera": a expansão pendente é
recalculada a pedido, com as mesmas funções que o staging usa — contrato
ativo no registry vs. manifesto em disco normalizado
(`normalizePackageContract`, `diffPackageAuthority`). Consequências:

- **Exata**: os hashes e a lista `expanded` são os mesmos que o staging
  vai exigir. O que o flutuante mostra é o que a aprovação cobre.
- **À prova de restart**: a descoberta não depende de memória — depois de
  um restart, a lista volta a aparecer (a *aprovação* é que não sobrevive;
  é preciso aprovar de novo, como antes).
- **Fail-closed**: se o manifesto mudou desde a falha do staging, os
  hashes mudam com ele; aprovar com os hashes antigos é recusado. Se o
  commit passou, a expansão some da lista porque o contrato ativo já é o
  novo. Uma redução de autoridade nunca aparece (não é expansão).

## API do kernel (`src/kernel/authority-expansions.ts`)

- `computePendingExpansion(container, pkg)` → `PendingAuthorityExpansion
  | null` (`{ package, beforeHash, afterHash, expanded, approved,
  approvedDecisionId? }`). Null quando não há nada por aprovar: sem
  contrato ativo, manifesto candidato inválido, ou sem crescimento.
- `listPendingExpansions(container)` → todas as pendentes, por pacote.
- `approvePendingExpansion(container, pkg, { decisionId?, beforeHash?,
  afterHash?, expanded? })` → regista a aprovação e devolve o registo
  (`AuthorityExpansionApproval`). Recalcula no momento da aprovação e
  recusa hashes/lista obsoletos. `decisionId` é gerado quando omitido.
- `AccessController.peekExpansionApproval(triplo)` → leitura não
  consumidora: diz se já existe aprovação para o triplo exato (para a UI
  mostrar "aprovado — falta o commit" sem gastar a aprovação).

Exportado da API pública (`logos`): `computePendingExpansion`,
`listPendingExpansions`, `approvePendingExpansion`,
`PendingAuthorityExpansion`, `ApproveExpansionOptions`. Módulos externos
podem requerer `kernel/authority-expansions` e `kernel/package-contract`
via `modulePrimitives()` (ports).

## Superfície MCP (módulo externo ThinkIac/tools — follow-up)

O contrato está em `src/modules/contracts/tools.ts`; a implementação vive
no repo ThinkIac/tools (`kernelTools`):

| Tool | Input | Output |
|---|---|---|
| `runtime_pending_expansions` | `{}` | `{ expansions: PendingAuthorityExpansion[] }` |
| `runtime_approve_expansion` | `{ package, beforeHash?, afterHash?, expanded? }` (`package` obrigatório; os restantes, quando passados, têm de bater com o recálculo) | `AuthorityExpansionApproval` (`{ decisionId, package, beforeHash, afterHash, expanded }`) |

## Fluxo do flutuante

1. Poll de `runtime_pending_expansions` (ou quando o centro de aprovações
   abre). Cada item é um cartão: pacote, lista `expanded`, hashes curtos,
   estado `approved`.
2. **Aprovar expansão** → `runtime_approve_expansion({ package,
   beforeHash, afterHash, expanded })` com os valores exibidos. Se o
   manifesto mudou entretanto, a tool recusa (`stale`) e o cartão deve ser
   atualizado com a nova listagem.
3. **Commit** → `runtime_commit({ package })`. A aprovação é consumida
   pelo staging; se o staging falhar noutro check depois, a aprovação já
   foi gasta e é preciso aprovar de novo.
4. Depois do commit com sucesso, a expansão desaparece da próxima
   listagem. Não há "negar": basta não aprovar.

## O que este PR não faz (follow-ups noutros repos)

- **ThinkIac/tools**: implementar as duas tools acima sobre estas
  funções (o `kernelTools` já as declara no contrato).
- **ThinkIac/stabilizer** (opcional, push em vez de poll): no
  `onStagingFailed`, quando o `StagingResult` traz o check
  `authority:expansion` com `ok: false`, emitir
  `authority:expansion-required` com o registo de
  `computePendingExpansion(container, pkg)`. Não é preciso para o
  flutuante funcionar — a descoberta por recálculo já cobre o caso.
