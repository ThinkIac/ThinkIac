# Aceite do Lógos — Fase 4 (#81)

Suíte: `tests/event-acceptance-phase4.test.ts`. Critério da especificação
(`thinkiac-logos-governanca.pdf`, plano em cinco fases): **nenhum bypass
entrega evento**.

## Como rodar

```sh
cd vendor/packages/logos
npm test -- tests/event-acceptance-phase4.test.ts
```

## O que cada teste prova

| Bypass / critério | Teste |
|---|---|
| (a) Delegação: aprovação direta do pacote não cobre entrega delegada; o flow precisa de recibo próprio (amarrado à cadeia de delegação) | `(a) bypass por delegação › aprovação direta do pacote não cobre a entrega delegada` |
| (a) Entrega delegada sem recibo próprio é negada; a aprovação direta sobrevive à negação | `(a) bypass por delegação › entrega delegada sem recibo próprio é negada` |
| (b) Manifesto aprovado cobre o evento; evento novo pede; manifesto novo invalida o antigo | `(b) bypass por mudança de manifest › manifesto aprovado cobre o evento…` |
| (b) Recibo pair amarrado ao manifesto antigo não vale depois da mudança | `(b) … › recibo pair amarrado ao manifesto antigo não vale…` |
| (b) Depois da mudança, sem nova aprovação em bloco nada roda | `(b) … › depois da mudança de manifesto, sem nova aprovação em bloco nada roda` |
| (c) Origem unverified nunca recebe "sempre": escolha `package`/`pair` sai `once`, com rebaixamento auditado e sem payload | `(c) bypass por origem unverified › escolha "sempre" de origem unverified vale uma vez…` |
| (c) Verificar a origem depois não promove os recibos `once` antigos | `(c) … › origem verificada depois não promove os recibos once antigos` |
| (d) `pair` vale para mesmo evento + origem + destino + operação; outra operação pede de novo | `(d) "sempre" suprime prompts… › pair vale para o mesmo evento…` |
| (d) `package` vale para outro evento do mesmo par; revogar volta a bloquear; recibo sobrevive a reinício | `(d) … › package vale para outro evento do mesmo par…` |
| (e) Negação do `$` não é superada por aprovação (nem publicar, nem assinar, nem com recibo `pair` pré-concedido) | `(e) negação do $ não é superada por aprovação › publicar e assinar fora do $ lança…` |
| (f) Ponta a ponta Tasks → Calendar → Flows: foco criado, `correlationId` preservado, zero prompts com aprovações de instalação | `(f) ponta a ponta… › foco: task criada → bloqueio de foco…` |
| (f) Emissão dupla: legado primeiro, canônico depois; envelope inválido não emite nada | `(f) … › emissão dupla: legado primeiro, canônico depois…` |
| (f) Preparo/falha: `updated` filtra por `changedFields`, `completed` remove o foco, `failed` audita; `updated` sem mudança não é emitido; anti-loop e dedupe | `(f) … › preparo e falha: updated filtra por changedFields…` |
| (f) Sem aprovação, a cadeia inteira é negada e a auditoria não vaza payload | `(f) … › sem aprovação, a cadeia inteira é negada…` |
| (f) O catálogo do perfil é o único: os 8 eventos declarados pelos pacotes (dinâmico, sem lista fixa no kernel); cada teste os registra no `beforeEach` via `registerDomainEvents` | `(f) … › o catálogo do perfil é o único…` |
| Regressão do CI do PR #84: com governança desligada (perfil `dev`), a autoridade estrita a montante nega com `AUTHORITY_DENIED` | `regressão do CI do PR #84 › com governança desligada (perfil dev)…` |

## Empilhamento

Esta suíte importa o envelope canônico (`src/kernel/event-envelope.ts`, PR
#83) e a governança v3 (`src/kernel/event-governance.ts` +
`src/kernel/governance-profile.ts`, PR #84). Ela foi aberta a partir da
`main` como PR draft e **só fica verde depois do merge dos PRs #83 e #84**
(ou de um rebase sobre eles): na `main` os módulos ainda não existem e o
vitest falha na importação. Não há bypass escondido nisso — é dependência
declarada, e o PR descreve o estado do CI de cada PR da pilha.

## Achados da Fase 4 (não corrigidos aqui — nada é mergeado nesta fase)

1. **CI do PR #82 vermelho**: só os testes isolados (`scriba-primary-key`,
   `extension-declarations`) falham — o filho isolado não consegue carregar
   o compilador `logostype` (`Access to this API has been restricted. Use
   --allow-fs-read`), e o fail-fast da Fase 0 transforma isso em erro de
   boot. O `npm test` principal passou. Follow-up da Fase 0.
2. **CI do PR #84 vermelho**: `tests/event-governance.test.ts > checks
   upstream strict request authority when delivery governance is disabled`
   esperava `AUTHORITY_DENIED` e recebeu `EVENT_REQUEST_DENIED` — o teste
   foi escrito para governança desligada, mas a Fase 2 liga a governança por
   padrão no perfil ThinkIac, então o teste roda com ela ligada. O teste
   corrigido (com perfil `dev`) está nesta suíte como regressão. No macOS o
   job falhou com exit 128 sem detalhe nas anotações — ver o log do job.
3. **CI do PR #83 verde** (ubuntu + macOS): envelope, `$` e emissão dupla
   passaram em `npm test`, build e passos isolados.
4. **Export a preservar na resolução do conflito de `src/index.ts`**:
   o adaptador do Flows (Fase 3, `lib/kernel-events.js`) importa
   `catalogEntryFor` de `logos`. O `src/index.ts` do PR #83 (head
   `53167f58`) já o exporta — verificado; o do PR #84 não tem o bloco do
   envelope (ramificou da `main` antes do #83). Na resolução do conflito
   de `src/index.ts` entre #83 e #84, manter os dois blocos: envelope do
   #83 (incluindo `catalogEntryFor`) + governança do #84.
5. **Recibo sem `manifestHash` não é invalidado por mudança de manifesto**
   (por desenho: `findReusableReceipt` só compara o hash "quando o recibo o
   amarra"). Um recibo concedido antes de qualquer manifesto existir
   continua válido depois de um `approveInstall`. Se o João quiser amarrar
   sempre, o `approve()` precisaria exigir manifesto — decisão para o
   fechamento, não um bypass testado aqui.
6. **Docs desatualizadas na `main`**: `docs/authority.md` diz que "entrega
   direta continua a usar recibos versão 2", mas a Fase 2 faz v1/v2 nunca
   autorizarem entregas novas. Vale alinhar o doc no fechamento.
