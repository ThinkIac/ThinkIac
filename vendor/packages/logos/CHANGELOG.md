# Changelog

## Unreleased

### Added

- Envelope canônico de eventos no kernel (`src/kernel/event-envelope.ts`):
  formato do envelope, builders, validação, emissão dupla legado +
  canônico (`EventBus.emitDual`), anti-loop e dedupe por `idempotencyKey`.
  O kernel define só o formato: o catálogo de eventos do perfil é dinâmico
  (`EventCatalog`) — montado no boot a partir dos `provides.events` (+
  `eventSchemas`) dos pacotes instalados e selado depois da fiação. Sem
  pacote, sem evento; um pacote novo registra os seus sem mudar o kernel.
  Ver `docs/events-canonical.md`.
- `$` em deny por padrão para publish/subscribe: pacote com lista `$` só
  alcança o próprio namespace e os nomes exatos declarados em `$` ou no
  manifesto (`emits`/`subscribes`); o kernel valida as assinaturas do
  manifesto contra o catálogo do perfil no boot. Eventos `logos:*` seguem
  isentos (exceção do kernel).
- Governança de eventos, Fase 2 (#81): aprovação em bloco na instalação
  (`EventGovernance.approveInstall`, amarrada ao hash do manifesto e à
  identidade da execução), prompt na primeira entrega nova com exatamente 4
  opções (negar / uma vez / sempre para o pacote / sempre para o par
  origem→destino, escopo sugerido: par), recibo v3 persistente e revogável
  (`receiptVersion: 3`, `scope`, `executionIdentity`, `grantedBy`,
  `grantedAt`, `revokedAt`) e tela de aprovações no Shell
  (`listApprovals()` + `revoke()`, com efeito imediato). Origem unverified
  nunca recebe "sempre": a escolha é rebaixada para `once` com registro
  explícito em auditoria. Recibo reutilizável exige `manifestHash`:
  `approve()` direto com escopo `package`/`pair` e sem ele lança, e no
  prompt a escolha degrada para `once` com auditoria
  (`reason: 'missing-manifest-hash'`); recibos sem o hash, inclusive os
  persistidos antes desta exigência, nunca autorizam entregas novas.
  Governança ligada por padrão no perfil ThinkIac
  (`resolveEventGovernanceOptions`); desligar só em perfil nomeado e visível
  dev/teste. Eventos `logos:*` são a única exceção. Ver
  `docs/event-governance.md`.
- Autoridade estrita com governança ligada (Fase 2, #81): os dois portões
  precisam passar — uma negação do manifesto veta a entrega mesmo com
  aprovação da governança (`AUTHORITY_DENIED`, lançado antes de qualquer
  prompt). O veto é rastreável: a decisão negada fica registrada no relatório
  de autoridade (`container.authority.report(pacote).operations` e
  `.violations`), sem payload. Ver `docs/authority.md` e
  `docs/event-governance.md`.

### Changed

- `CANONICAL_EVENT_CATALOG` (o catálogo fixo com os 8 eventos de
  Tasks/Calendar/Flows no kernel) foi removido: ele quebrava o Lógos por
  perfil. Os pacotes passam a declarar seus eventos no manifesto e os
  adaptadores da Fase 3 passam a ler `getEventCatalog().entries()`. Os
  `provides.events` de um pacote são as declarações que montam o catálogo
  — declarar um evento novo no próprio namespace é válido, não erro.
- Removed the built-in runtime module list. Runtime capabilities are discovered
  from external packages exporting `createRuntimeModule(host)`.
- Added the capability-neutral declaration shape and `register:<type>` delivery
  path.
- Reframed the package documentation around the launcher boundary. HTTP,
  tools, hooks, commands, views, data, stabilization policy and other host
  capabilities are no longer documented as intrinsic Lógos features.

### Transitional compatibility

- `bootstrap()` and the existing public facades remain available.
- The event kernel, scanner, registry, authority, stabilization and isolation
  code have not all been extracted yet.
- External ThinkIac modules still use dedicated scanner ports for parts of the
  legacy `@register_*` vocabulary.

See [MIGRATION.md](MIGRATION.md) and
[docs/architecture.md](docs/architecture.md) for the exact boundary.

## 2.0.0

The 2.0 release introduced the compatibility runtime that is now being split
into the launcher and external modules. Historical capability details belong to
the host release notes rather than this launcher changelog.
