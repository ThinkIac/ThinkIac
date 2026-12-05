// kernel/event-envelope.ts — Envelope canônico de eventos do Lógos.
//
// O kernel define SÓ o formato do envelope: a regra de nome
// `<pacote>:<entidade>.<ação>`, a validação estrutural, `changedFields`,
// idempotência, anti-loop e `$` em deny. Ele NÃO define eventos de domínio.
//
// Os eventos de domínio são declarados pelos pacotes — no manifesto
// (`provides.events`, com o payload em `provides.eventSchemas`) — e o kernel
// monta o catálogo do perfil no boot a partir dos pacotes instalados,
// selando-o depois da descoberta (ver `EventCatalog` e o `bootstrap()`).
// Um perfil sem Calendar não tem `calendar:event.*`: assinar esse evento é
// evento desconhecido. Um pacote novo (ex.: `memory`) registra os seus sem
// mudar o kernel. Os únicos eventos que pertencem ao kernel são os `logos:*`
// — e o namespace `logos:` é reservado: nenhum pacote pode declarar nele.
//
// Correção do PR #83 (issue #81): a primeira versão deste módulo congelava
// no kernel um catálogo com os 8 eventos de Tasks/Calendar/Flows
// ("estendê-lo é mudar o kernel"), o que quebrava o Lógos por perfil. As
// definições dos 8 eventos não sumiram — elas vivem agora onde sempre
// deveriam viver: nas declarações dos pacotes (ver
// `buildEventCatalogFromContracts` e o teste `tests/event-envelope.test.ts`,
// que registra os 8 via API pública, como um pacote faria). O envelope, os
// nomes e o formato são idênticos aos da Fase 1.
//
// Envelope (versão 1):
//
//   {
//     id: "evt_…", name: "tasks:task.created", version: 1,
//     occurredAt: "2026-12-05T18:00:00-03:00",          // ISO 8601 com fuso
//     source: { package: "tasks", entityId: "task_123" },
//     actor: { type: "user | flow | system", id: "…" },
//     correlationId: "corr_…",
//     idempotencyKey: "tasks:task_123:created:1",
//     data: { /* payload mínimo do evento */ },
//     changedFields: ["title", "dueAt"],                 // só em *.updated
//   }
//
// Decisões de compatibilidade com a Fase 1 dos pacotes (não mudar sem justificar):
//
// - `changedFields`/`previous`/`current` vivem em `data` nos três pacotes, e a
//   especificação os mostra no topo do envelope. O kernel emite nos DOIS
//   lugares (o topo espelha `data.changedFields`); a validação aceita os dois,
//   para não rejeitar envelopes já emitidos pelos pacotes.
// - `*.updated` aceita um fingerprint opcional na chave
//   (`...:updated:1:<hash12>`, formato do Calendar), sem o qual dois updates
//   diferentes do mesmo evento seriam indistinguíveis de uma reentrega.
// - `actor.type` canônico é `user | flow | system`; `agent` é aceito por
//   compatibilidade (o Flows o usa) e validado como tal.
// - O envelope não é congelado: o bus entrega o payload por referência e
//   assinantes legados podem mutá-lo; consumidores devem tratá-lo como
//   somente-leitura.
//
// O tipo de evento é este módulo TypeScript. A forma LogosType (`.type`) do
// mesmo contrato é trabalho da Fase 0 — o compilador ainda está fixado a um
// commit (`logostype` sem versão publicada) e o boot ainda não carrega tipos
// `.type` do próprio kernel. Quando a Fase 0 pousar, a interface
// `CanonicalEventEnvelope` abaixo é o contrato que o `.type` deve espelhar.

'use strict';

import { createHash, randomUUID } from 'node:crypto';
import type { PackageContractV1 } from './package-contract';

export const EVENT_ENVELOPE_VERSION = 1 as const;

/** Tipos de ator do envelope. `agent` é compatibilidade (Flows); o canônico é `user | flow | system`. */
export type CanonicalEventActorType = 'user' | 'flow' | 'system' | 'agent';

export interface CanonicalEventActor {
  type: CanonicalEventActorType;
  id: string | null;
}

export interface CanonicalEventEnvelope {
  id: string;
  name: string;
  version: 1;
  occurredAt: string;
  source: { package: string; entityId: string };
  actor: CanonicalEventActor;
  correlationId: string;
  idempotencyKey: string;
  data: Record<string, any>;
  /** Espelho de `data.changedFields` (especificação); só em `*.updated`. */
  changedFields?: string[];
}

export interface CanonicalCatalogEntry {
  name: string;
  package: string;
  entity: string;
  action: string;
  /** Nome legado correspondente, ou null quando o evento nasceu canônico. */
  legacy: string | null;
  /** Payload mínimo obrigatório em `data`. */
  data: string[];
  /** Campos admitidos em `data` além do mínimo. */
  optionalData?: string[];
  description: string;
  /**
   * Template da `idempotencyKey`, com `{package}`, `{entityId}`, `{action}`
   * e `{data.<campo>}`. Sem ele, vale o padrão
   * `{package}:{entityId}:{action}:1`.
   *
   * É o mecanismo genérico que cobre eventos por execução: um evento cujo
   * payload carrega `executionId` é chaveado por execução (ver
   * `entryFromContractEvent`), em vez de o kernel conhecer o evento por
   * nome — duas execuções do mesmo flow não colidem na mesma chave.
   */
  idempotencyTemplate?: string;
}

export interface CanonicalEventValidation {
  ok: boolean;
  errors: string[];
}

/**
 * Nome legado → nome canônico. `calendar:cancelled` é tratado como deleção.
 *
 * Tabela de compatibilidade da transição, não definição de eventos: ela só
 * traduz os nomes antigos de um nível, que serão removidos com os legados.
 * Não inclua eventos novos aqui — declare-os no manifesto do pacote.
 */
export const LEGACY_EVENT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'tasks:created': 'tasks:task.created',
  'tasks:updated': 'tasks:task.updated',
  'tasks:completed': 'tasks:task.completed',
  'tasks:deleted': 'tasks:task.deleted',
  'calendar:created': 'calendar:event.created',
  'calendar:updated': 'calendar:event.updated',
  'calendar:deleted': 'calendar:event.deleted',
  'calendar:cancelled': 'calendar:event.deleted',
});

/** `<pacote>:<entidade>.<ação>` — o `::` duplo não é sintaxe de evento do Lógos. */
const CANONICAL_EVENT_SHAPE = /^([a-z0-9][a-z0-9._-]*):([a-z0-9][a-z0-9._-]*)\.([a-z0-9][a-z0-9._-]+)$/;
/** ISO 8601 com fuso obrigatório (`Z` ou `±HH:MM`). */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const ACTOR_TYPES: ReadonlySet<string> = new Set(['user', 'flow', 'system', 'agent']);

export function isCanonicalEventShape(name: unknown): name is string {
  return typeof name === 'string' && CANONICAL_EVENT_SHAPE.test(name);
}

/** Decompõe `<pacote>:<entidade>.<ação>`; null quando o nome não tem o formato. */
export function parseCanonicalEventName(name: string): { package: string; entity: string; action: string } | null {
  const match = CANONICAL_EVENT_SHAPE.exec(name);
  if (!match) return null;
  return { package: match[1], entity: match[2], action: match[3] };
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && [...left].sort().every((item, index) => item === [...right].sort()[index]);
}

function sameEntry(left: Readonly<CanonicalCatalogEntry>, right: Readonly<CanonicalCatalogEntry>): boolean {
  // Só o comportamento conta para o conflito: `description` e
  // `optionalData` são metadados (o manifesto e o adaptador do pacote
  // podem descrever o mesmo evento com riqueza diferente sem conflitar).
  return left.name === right.name
    && left.package === right.package
    && left.entity === right.entity
    && left.action === right.action
    && left.legacy === right.legacy
    && sameStringList(left.data, right.data)
    && (left.idempotencyTemplate ?? null) === (right.idempotencyTemplate ?? null);
}

function freezeEntry(entry: CanonicalCatalogEntry): Readonly<CanonicalCatalogEntry> {
  // O cast é necessário: `Object.freeze` torna os arrays `readonly`, e a
  // interface declara `data: string[]` (o conteúdo não é mutado em runtime).
  return Object.freeze({
    ...entry,
    data: Object.freeze([...entry.data]),
    optionalData: entry.optionalData ? Object.freeze([...entry.optionalData]) : undefined,
  }) as Readonly<CanonicalCatalogEntry>;
}

/** Tradução reversa da tabela de legados (compatibilidade da transição). */
function legacyForCanonicalName(name: string): string | null {
  for (const [legacy, canonical] of Object.entries(LEGACY_EVENT_NAMES)) {
    if (canonical === name) return legacy;
  }
  return null;
}

/**
 * Deriva a entrada de catálogo de um evento declarado no manifesto de um
 * pacote (`provides.events` + `provides.eventSchemas`):
 *
 * - `data` = campos obrigatórios do `payloadSchema.required` do schema do
 *   evento; sem schema declarado, `data` é `[]` e a validação do envelope
 *   cobre só a estrutura (os pacotes precisam declarar `eventSchemas` para
 *   a validação estrita de payload voltar — ver `docs/events-canonical.md`).
 * - `optionalData` = demais propriedades do `payloadSchema.properties`.
 * - `legacy` = tradução reversa da tabela de compatibilidade, quando houver.
 * - `idempotencyTemplate` = regra genérica para eventos por execução: um
 *   evento cujo payload carrega `executionId` é chaveado por entidade +
 *   execução (`{package}:{data.<id>}:{action}:{data.executionId}`), para
 *   duas execuções não colidirem na mesma chave.
 */
function entryFromContractEvent(name: string, contract: PackageContractV1): CanonicalCatalogEntry {
  const parsed = parseCanonicalEventName(name);
  if (!parsed) throw new TypeError(`[logos] evento canônico inválido: ${name} (esperado <pacote>:<entidade>.<ação>)`);
  const schema = contract.provides.eventSchemas?.[name];
  const payloadSchema = isRecord(schema?.payloadSchema) ? schema.payloadSchema : {};
  const required = Array.isArray(payloadSchema.required)
    ? payloadSchema.required.filter((field): field is string => typeof field === 'string')
    : [];
  const properties = isRecord(payloadSchema.properties) ? Object.keys(payloadSchema.properties) : [];
  let idempotencyTemplate: string | undefined;
  if (required.includes('executionId')) {
    const entityIdField = required.find(field => field !== 'executionId' && field.endsWith('Id'));
    if (entityIdField) idempotencyTemplate = `{package}:{data.${entityIdField}}:{action}:{data.executionId}`;
  }
  return {
    name,
    package: contract.package.name,
    entity: parsed.entity,
    action: parsed.action,
    legacy: legacyForCanonicalName(name),
    data: required,
    optionalData: properties.filter(field => !required.includes(field)),
    description: '',
    ...(idempotencyTemplate ? { idempotencyTemplate } : {}),
  };
}

/**
 * Catálogo de eventos de um perfil: o conjunto dos eventos declarados pelos
 * pacotes instalados naquele perfil. O kernel não define eventos de domínio;
 * ele só guarda, valida e sela o que os pacotes declararam.
 *
 * Ciclo de vida: o catálogo nasce vazio, recebe registros durante a
 * descoberta dos pacotes no boot (`registerContract` / `register`) e é
 * selado depois da fiação (`seal()`). Registrar depois de selado lança —
 * um pacote instalado depois do boot entra por `addContractToCatalog`,
 * que constrói um novo catálogo selado sem mutar o anterior.
 */
export class EventCatalog {
  private readonly byName = new Map<string, Readonly<CanonicalCatalogEntry>>();
  private sealedFlag = false;

  constructor(initial: ReadonlyArray<CanonicalCatalogEntry> = []) {
    for (const entry of initial) this.register(entry);
  }

  get sealed(): boolean {
    return this.sealedFlag;
  }

  get size(): number {
    return this.byName.size;
  }

  /** Foto congelada das entradas, na ordem de registro. */
  entries(): ReadonlyArray<Readonly<CanonicalCatalogEntry>> {
    return Object.freeze([...this.byName.values()]);
  }

  entryFor(name: string): Readonly<CanonicalCatalogEntry> | null {
    return this.byName.get(name) ?? null;
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  /**
   * Registra uma entrada declarada por um pacote. Idempotente quando a
   * entrada já existe idêntica; lança em conflito (mesmo nome, outra
   * definição), em nome fora do formato, em namespace alheio e após o selo.
   * O namespace `logos:` é reservado ao kernel.
   */
  register(entry: CanonicalCatalogEntry): void {
    const parsed = parseCanonicalEventName(entry.name);
    if (!parsed) throw new TypeError(`[logos] evento canônico inválido: ${entry.name} (esperado <pacote>:<entidade>.<ação>)`);
    if (parsed.package !== entry.package || parsed.entity !== entry.entity || parsed.action !== entry.action) {
      throw new TypeError(`[logos] evento ${entry.name} não bate com o pacote/entidade/ação declarados`);
    }
    if (entry.package === 'logos') throw new TypeError(`[logos] namespace logos: é reservado ao kernel (o pacote não pode declarar ${entry.name})`);
    if (!Array.isArray(entry.data)) throw new TypeError(`[logos] evento ${entry.name} precisa declarar data como lista de campos`);
    const existing = this.byName.get(entry.name);
    if (existing) {
      if (sameEntry(existing, entry)) return;
      throw new TypeError(`[logos] evento ${entry.name} já registrado pelo pacote ${existing.package} com outra definição`);
    }
    if (this.sealedFlag) {
      throw new TypeError(`[logos] catálogo de eventos selado: ${entry.name} precisa ser declarado no manifesto antes do boot`);
    }
    this.byName.set(entry.name, freezeEntry(entry));
  }

  /**
   * Registra os `provides.events` de um contrato de pacote (o manifesto é
   * a fonte). Nomes legados e chamadas `::` não são eventos canônicos e
   * passam direto. Um `provides` fora do próprio namespace nega o registro.
   */
  registerContract(contract: PackageContractV1): void {
    for (const name of contract.provides.events ?? []) {
      if (!isCanonicalEventShape(name)) continue;
      const parsed = parseCanonicalEventName(name);
      if (!parsed) continue;
      if (parsed.package === 'logos') {
        throw new TypeError(`[logos] ${contract.package.name} não pode declarar o evento ${name} do namespace logos: (reservado ao kernel)`);
      }
      if (parsed.package !== contract.package.name) {
        throw new TypeError(`[logos] ${contract.package.name} não pode emitir o evento canônico ${name} do pacote ${parsed.package}`);
      }
      this.register(entryFromContractEvent(name, contract));
    }
  }

  /** Remove as entradas de um pacote (só antes do selo; usado quando o pacote é negado no boot). */
  unregisterPackage(packageName: string): void {
    if (this.sealedFlag) throw new TypeError('[logos] catálogo de eventos selado: não é possível remover pacotes');
    for (const [name, entry] of [...this.byName.entries()]) {
      if (entry.package === packageName) this.byName.delete(name);
    }
  }

  seal(): void {
    this.sealedFlag = true;
  }
}

/** Catálogo do perfil corrente (o do boot). Testes e usos avulsos usam o padrão; o boot o substitui pelo montado. */
let defaultCatalog = new EventCatalog();

export function getEventCatalog(): EventCatalog {
  return defaultCatalog;
}

export function setEventCatalog(catalog: EventCatalog): void {
  defaultCatalog = catalog;
}

/** Descarta o catálogo corrente e volta a um catálogo vazio (testes). */
export function resetEventCatalog(): EventCatalog {
  defaultCatalog = new EventCatalog();
  return defaultCatalog;
}

export function createEventCatalog(initial: ReadonlyArray<CanonicalCatalogEntry> = []): EventCatalog {
  return new EventCatalog(initial);
}

/** Sela o catálogo do perfil: depois daqui, nenhum evento novo entra sem novo boot/ativação. */
export function sealEventCatalog(catalog: EventCatalog = defaultCatalog): void {
  catalog.seal();
}

/**
 * Registra eventos declarados em código por um pacote (o caminho dos
 * adaptadores dos pacotes e dos testes). O manifesto continua sendo a fonte
 * preferida no boot (`registerContract`); este é o registro explícito.
 */
export function registerDomainEvents(
  packageName: string,
  entries: ReadonlyArray<Omit<CanonicalCatalogEntry, 'package'>>,
  catalog: EventCatalog = defaultCatalog,
): void {
  for (const entry of entries) catalog.register({ ...entry, package: packageName });
}

/** Registra os `provides.events` de um contrato no catálogo (ver `EventCatalog.registerContract`). */
export function registerContractEvents(contract: PackageContractV1, catalog: EventCatalog = defaultCatalog): void {
  catalog.registerContract(contract);
}

/**
 * Monta o catálogo de um perfil a partir dos contratos dos pacotes
 * instalados e o sela. É o que o boot faz: sem pacote, sem evento.
 */
export function buildEventCatalogFromContracts(contracts: ReadonlyArray<PackageContractV1>): EventCatalog {
  const catalog = new EventCatalog();
  for (const contract of contracts) catalog.registerContract(contract);
  catalog.seal();
  return catalog;
}

/**
 * Ativação tardia de um pacote: constrói um novo catálogo selado com as
 * entradas atuais + os `provides` do contrato, sem mutar o anterior.
 * Retorna o catálogo de entrada quando nada de novo foi declarado.
 */
export function addContractToCatalog(contract: PackageContractV1, catalog: EventCatalog = defaultCatalog): EventCatalog {
  const next = new EventCatalog(catalog.entries());
  const before = next.size;
  next.registerContract(contract);
  if (next.size === before) return catalog;
  next.seal();
  return next;
}

export function catalogEntryFor(name: string, catalog: EventCatalog = defaultCatalog): Readonly<CanonicalCatalogEntry> | null {
  return catalog.entryFor(name);
}

export function isCanonicalEventName(name: unknown, catalog: EventCatalog = defaultCatalog): name is string {
  return typeof name === 'string' && catalog.entryFor(name) !== null;
}

export function canonicalNameForLegacy(name: string): string | null {
  return LEGACY_EVENT_NAMES[name] ?? null;
}

export function legacyNameForCanonical(name: string, catalog: EventCatalog = defaultCatalog): string | null {
  return catalog.entryFor(name)?.legacy ?? legacyForCanonicalName(name);
}

export function isLegacyEventName(name: unknown): name is string {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(LEGACY_EVENT_NAMES, name);
}

export function newEventId(): string {
  return `evt_${randomUUID()}`;
}

export function newCorrelationId(): string {
  return `corr_${randomUUID()}`;
}

/** `'tasks:task.completed'` → `'completed'` (último segmento do nome). */
export function eventAction(name: string): string {
  return String(name ?? '').split('.').pop() ?? '';
}

/** Fingerprint determinístico de um conteúdo (mesmo formato do Calendar). */
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 12);
}

/**
 * Formato da especificação: `<pacote>:<entityId>:<ação>:<versão>`, com um
 * fingerprint opcional (`...:1:<hash12>`) para diferenciar updates de
 * reentregas.
 */
export function idempotencyKeyFor({ package: pkg, entityId, action, version = EVENT_ENVELOPE_VERSION, fingerprint: fp }: {
  package: string; entityId: string; action: string; version?: number; fingerprint?: string;
}): string {
  const base = `${pkg}:${entityId}:${action}:${version}`;
  return fp ? `${base}:${fp}` : base;
}

/** Resolve a chave da entrada: o template dela, ou o formato padrão. */
function resolveIdempotencyKey(
  entry: Readonly<CanonicalCatalogEntry>,
  entityId: string,
  data: Record<string, any>,
  fingerprintValue?: string,
): string {
  if (entry.idempotencyTemplate) {
    return entry.idempotencyTemplate
      .replaceAll('{package}', entry.package)
      .replaceAll('{entityId}', entityId)
      .replaceAll('{action}', entry.action)
      .replace(/\{data\.([A-Za-z0-9_]+)\}/g, (_match, field: string) => String(data?.[field] ?? ''));
  }
  return idempotencyKeyFor({ package: entry.package, entityId, action: entry.action, fingerprint: fingerprintValue });
}

function isActorType(value: unknown): value is CanonicalEventActorType {
  return typeof value === 'string' && ACTOR_TYPES.has(value);
}

/**
 * Normaliza o ator (mesma regra dos três pacotes): objeto preservado com
 * `type`/`id` preenchidos, string vira `{ type: 'user', id }`, `originFlowId`
 * vira `{ type: 'flow', id: originFlowId }`, e o padrão é
 * `{ type: 'user', id: 'user' }`. Tipo desconhecido cai para `'user'`.
 */
export function normalizeActor(actor: unknown, originFlowId?: string | null): CanonicalEventActor {
  if (actor && typeof actor === 'object') {
    const type = (actor as any).type;
    const id = (actor as any).id;
    return { type: isActorType(type) ? type : 'user', id: typeof id === 'string' ? id : (id ?? null) };
  }
  if (typeof actor === 'string' && actor) return { type: 'user', id: actor };
  if (originFlowId) return { type: 'flow', id: originFlowId };
  return { type: 'user', id: 'user' };
}

/** Campos do modelo compartilhado que mudaram (ordem estável). */
export function diffChangedFields(before: Record<string, any> | null | undefined, after: Record<string, any> | null | undefined): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...keys].filter(key => (before ?? {})[key] !== (after ?? {})[key]).sort();
}

function pickFields(snapshot: Record<string, any> | null | undefined, fields: string[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const field of fields) out[field] = snapshot?.[field] ?? null;
  return out;
}

/** Duck-type do envelope (mesmo critério do Calendar): distingue o evento do catálogo de um payload legado. */
export function isCanonicalEnvelope(value: unknown): value is CanonicalEventEnvelope {
  return !!value
    && typeof value === 'object'
    && typeof (value as any).id === 'string'
    && typeof (value as any).name === 'string'
    && typeof (value as any).version === 'number'
    && typeof (value as any).occurredAt === 'string'
    && !!(value as any).source
    && typeof (value as any).source.package === 'string'
    && !!(value as any).data
    && typeof (value as any).data === 'object';
}

function sameStringSet(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every(item => right.includes(item));
}

function validateChangedFields(data: Record<string, any>, errors: string[]): void {
  const changed = data.changedFields;
  if (!Array.isArray(changed) || changed.length === 0 || changed.some(field => typeof field !== 'string' || !field)) {
    errors.push('data.changedFields é obrigatório em *.updated e precisa listar ao menos um campo');
    return;
  }
  for (const side of ['previous', 'current'] as const) {
    const snapshot = data[side];
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      errors.push(`data.${side} é obrigatório em *.updated e precisa ser um objeto`);
      continue;
    }
    if (!sameStringSet(Object.keys(snapshot), changed)) {
      errors.push(`data.${side} precisa conter exatamente os campos de data.changedFields (restrito ao que mudou)`);
    }
  }
}

/**
 * Validação estrutural do envelope + catálogo do perfil. Não exige que o
 * envelope tenha `changedFields` no topo (os pacotes da Fase 1 ainda não o
 * emitem), mas quando presente ele precisa espelhar `data.changedFields`.
 * Um nome fora do catálogo do perfil é evento desconhecido: nenhum pacote
 * instalado o declara.
 */
export function validateCanonicalEvent(value: unknown, catalog: EventCatalog = defaultCatalog): CanonicalEventValidation {
  const errors: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: ['envelope precisa ser um objeto'] };
  }
  const envelope = value as Partial<CanonicalEventEnvelope> & Record<string, any>;
  if (typeof envelope.id !== 'string' || !envelope.id.startsWith('evt_')) errors.push('id é obrigatório e precisa começar com evt_');
  if (typeof envelope.name !== 'string' || !envelope.name) {
    errors.push('name é obrigatório');
    return { ok: false, errors };
  }
  const entry = catalog.entryFor(envelope.name);
  if (!entry) {
    errors.push(`name ${envelope.name} não está no catálogo de eventos do perfil (nenhum pacote instalado o declara)`);
    return { ok: false, errors };
  }
  if (envelope.version !== EVENT_ENVELOPE_VERSION) errors.push(`version precisa ser ${EVENT_ENVELOPE_VERSION}`);
  if (typeof envelope.occurredAt !== 'string' || !ISO_WITH_ZONE.test(envelope.occurredAt) || Number.isNaN(Date.parse(envelope.occurredAt))) {
    errors.push('occurredAt precisa ser ISO 8601 com fuso');
  }
  if (!envelope.source || typeof envelope.source !== 'object'
    || typeof envelope.source.package !== 'string' || !envelope.source.package
    || typeof envelope.source.entityId !== 'string' || !envelope.source.entityId) {
    errors.push('source.package e source.entityId são obrigatórios');
  } else if (envelope.source.package !== entry.package) {
    errors.push(`source.package precisa ser ${entry.package} para o evento ${envelope.name}`);
  }
  if (!envelope.actor || typeof envelope.actor !== 'object' || !isActorType(envelope.actor.type)) {
    errors.push('actor.type precisa ser user, flow, system ou agent');
  } else if (envelope.actor.id !== null && typeof envelope.actor.id !== 'string') {
    errors.push('actor.id precisa ser string ou null');
  }
  if (typeof envelope.correlationId !== 'string' || !envelope.correlationId.startsWith('corr_')) {
    errors.push('correlationId é obrigatório e precisa começar com corr_');
  }
  if (!envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
    errors.push('data precisa ser um objeto');
    return { ok: false, errors };
  }
  for (const field of entry.data) {
    if (!Object.prototype.hasOwnProperty.call(envelope.data, field)) errors.push(`data.${field} é obrigatório para ${envelope.name}`);
  }
  if (typeof envelope.idempotencyKey !== 'string' || !envelope.idempotencyKey) {
    errors.push('idempotencyKey é obrigatório');
  } else if (entry.idempotencyTemplate) {
    const expected = resolveIdempotencyKey(entry, envelope.source?.entityId ?? '', envelope.data);
    if (envelope.idempotencyKey !== expected) errors.push(`idempotencyKey de ${envelope.name} precisa ser ${expected}`);
  } else if (envelope.source && typeof envelope.source.entityId === 'string') {
    const expected = idempotencyKeyFor({ package: entry.package, entityId: envelope.source.entityId, action: entry.action });
    if (envelope.idempotencyKey !== expected && !envelope.idempotencyKey.startsWith(`${expected}:`)) {
      errors.push(`idempotencyKey precisa ser ${expected} (ou ${expected}:<fingerprint> em *.updated)`);
    }
  }
  const isUpdated = envelope.name.endsWith('.updated');
  if (isUpdated) {
    validateChangedFields(envelope.data, errors);
    if (envelope.changedFields !== undefined) {
      if (!Array.isArray(envelope.changedFields) || !sameStringSet(envelope.changedFields, envelope.data.changedFields ?? [])) {
        errors.push('changedFields (topo) precisa espelhar data.changedFields');
      }
    }
  } else if (envelope.changedFields !== undefined) {
    errors.push('changedFields só existe em *.updated');
  }
  return { ok: errors.length === 0, errors };
}

export interface BuildCanonicalEventInput {
  name: string;
  entityId: string;
  data: Record<string, any>;
  actor?: unknown;
  correlationId?: string;
  idempotencyKey?: string;
  occurredAt?: string;
  originFlowId?: string | null;
  /** Fingerprint de conteúdo (Calendar): diferencia updates de reentregas na chave. */
  fingerprint?: string;
  /**
   * Snapshots do modelo compartilhado (só em `*.updated`): `changedFields` /
   * `previous` / `current` são derivados. Sem mudança, o builder lança —
   * updated sem mudança no modelo compartilhado não é emitido.
   */
  before?: Record<string, any> | null;
  after?: Record<string, any> | null;
}

/**
 * Monta o envelope canônico. O nome precisa estar no catálogo do perfil
 * (declarado por um pacote instalado); `*.updated` exige `changedFields`
 * não vazio (derivado de `before`/`after` ou informado em `data`); demais
 * campos seguem a entrada do evento no catálogo.
 */
export function buildCanonicalEvent(input: BuildCanonicalEventInput, catalog: EventCatalog = defaultCatalog): CanonicalEventEnvelope {
  const entry = catalog.entryFor(input.name);
  if (!entry) throw new TypeError(`[logos] evento canônico desconhecido: ${input.name} (nenhum pacote instalado o declara — verifique provides.events do manifesto)`);
  if (!input.entityId || typeof input.entityId !== 'string') throw new TypeError('[logos] entityId é obrigatório');
  if (!input.data || typeof input.data !== 'object' || Array.isArray(input.data)) throw new TypeError('[logos] data precisa ser um objeto');
  const data: Record<string, any> = { ...input.data };
  const isUpdated = input.name.endsWith('.updated');
  if (input.before !== undefined || input.after !== undefined) {
    if (!isUpdated) throw new TypeError('[logos] before/after só fazem sentido em *.updated');
    const changed = diffChangedFields(input.before, input.after);
    if (changed.length === 0) {
      throw new TypeError(`[logos] ${input.name} sem mudança no modelo compartilhado não é emitido`);
    }
    data.changedFields = changed;
    data.previous = pickFields(input.before, changed);
    data.current = pickFields(input.after, changed);
  }
  for (const field of entry.data) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) {
      throw new TypeError(`[logos] data.${field} é obrigatório para ${input.name}`);
    }
  }
  if (isUpdated) {
    if (!Array.isArray(data.changedFields) || data.changedFields.length === 0) {
      throw new TypeError(`[logos] ${input.name} exige changedFields não vazio`);
    }
  }
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  if (!ISO_WITH_ZONE.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
    throw new TypeError('[logos] occurredAt precisa ser ISO 8601 com fuso');
  }
  const originFlowId = input.originFlowId ?? (typeof data.originFlowId === 'string' ? data.originFlowId : null);
  const envelope: CanonicalEventEnvelope = {
    id: newEventId(),
    name: input.name,
    version: EVENT_ENVELOPE_VERSION,
    occurredAt,
    source: { package: entry.package, entityId: input.entityId },
    actor: normalizeActor(input.actor, originFlowId),
    correlationId: input.correlationId ?? newCorrelationId(),
    idempotencyKey: input.idempotencyKey ?? resolveIdempotencyKey(entry, input.entityId, data, input.fingerprint),
    data,
  };
  if (isUpdated) envelope.changedFields = [...data.changedFields];
  return envelope;
}

/**
 * `flows:execution.failed` no formato exato do Flows: a chave carrega o
 * `executionId` (cada execução é única; `...:failed:1` por flow colidiria
 * entre execuções) e a `correlationId` padrão é `corr_<executionId>`. A
 * chave vem do template da entrada do evento no catálogo — o kernel não
 * conhece o evento por nome; sem a entrada registrada, o builder lança
 * como qualquer `buildCanonicalEvent` de evento desconhecido.
 */
export function buildExecutionFailedEvent({ flowId, executionId, error, correlationId, occurredAt, actor }: {
  flowId: string; executionId: string; error: string; correlationId?: string; occurredAt?: string; actor?: unknown;
}, catalog: EventCatalog = defaultCatalog): CanonicalEventEnvelope {
  const corr = correlationId ?? `corr_${executionId || 'unknown'}`;
  return buildCanonicalEvent({
    name: 'flows:execution.failed',
    entityId: String(flowId || ''),
    data: { flowId: String(flowId || ''), executionId: String(executionId || ''), error: String(error || 'erro desconhecido'), correlationId: corr },
    correlationId: corr,
    occurredAt,
    actor: actor ?? { type: 'flow', id: String(flowId || '') },
    idempotencyKey: `flows:${flowId || ''}:failed:${executionId || ''}`,
  }, catalog);
}

/**
 * Anti-loop: um evento emitido por um flow nunca volta para o mesmo flow.
 * Checa `actor` e `data.originFlowId` (o registro criado por automação guarda
 * a origem nos dois lugares). A decisão vive no consumidor (o Flows já a
 * implementa em `shouldDeliver`); o kernel só oferece o predicado.
 */
export function shouldDeliverToFlow(envelope: unknown, flowId: string | null | undefined): boolean {
  if (!flowId || !envelope || typeof envelope !== 'object') return true;
  const actor = (envelope as any).actor;
  if (actor && actor.type === 'flow' && actor.id === flowId) return false;
  const data = (envelope as any).data;
  if (data && typeof data === 'object' && data.originFlowId === flowId) return false;
  return true;
}

/**
 * Filtro por `changedFields` (mesma regra do Flows): um gatilho que declara
 * campos de interesse só reage a `*.updated` quando ao menos um deles mudou.
 * Criados e payloads legados passam direto.
 */
export function matchesChangedFields(envelope: unknown, wanted: readonly string[] | null | undefined): boolean {
  if (!wanted || wanted.length === 0) return true;
  if (!isCanonicalEnvelope(envelope)) return true;
  if (typeof envelope.name === 'string' && envelope.name.endsWith('.updated')) {
    const changed = (envelope as any).data?.changedFields;
    if (!Array.isArray(changed)) return true;
    return changed.some((field: string) => wanted.includes(field));
  }
  return true;
}

/**
 * Dedupe por `idempotencyKey` para o lado consumidor (o Flows já dedupa no
 * histórico de runs; o Calendar, no modelo `IntegrationInbox`). Limitado
 * (FIFO) para não crescer sem fim. Não usar no lado da emissão para fatos
 * repetíveis: um fato genuinamente repetido (ex.: concluir a mesma tarefa
 * duas vezes) tem a mesma chave que uma reentrega — por isso `emitDual`
 * só dedupa quando o chamador passa um `EventDedupe` explicitamente.
 */
export class EventDedupe {
  private seenKeys = new Map<string, true>();

  constructor(private maxEntries = 10_000) {}

  has(key: string): boolean {
    return this.seenKeys.has(key);
  }

  /** Registra a chave; retorna `false` quando ela já tinha sido vista. */
  mark(key: string): boolean {
    if (this.seenKeys.has(key)) return false;
    this.seenKeys.set(key, true);
    while (this.seenKeys.size > this.maxEntries) {
      const oldest = this.seenKeys.keys().next().value;
      if (oldest === undefined) break;
      this.seenKeys.delete(oldest);
    }
    return true;
  }

  get size(): number {
    return this.seenKeys.size;
  }

  clear(): void {
    this.seenKeys.clear();
  }
}

/**
 * Valida o manifesto de um pacote contra o catálogo do perfil (boot).
 *
 * Os `provides.events` SÃO as declarações que montam o catálogo — declarar
 * um evento novo no próprio namespace é válido, não erro. O que nega o
 * pacote: `provides` fora do próprio namespace (ou no namespace `logos:`,
 * reservado ao kernel) e `subscribes`/`publish`/`transform`/`veto`/
 * `request` a um evento canônico que nenhum pacote instalado emite. Nomes
 * legados não são validados — depreciados, não removidos.
 */
export function validateManifestEvents(contract: PackageContractV1, catalog: EventCatalog = defaultCatalog): CanonicalEventValidation {
  const errors: string[] = [];
  const pkg = contract.package.name;
  for (const name of contract.provides.events ?? []) {
    if (!isCanonicalEventShape(name)) continue;
    const parsed = parseCanonicalEventName(name);
    if (!parsed) continue;
    if (parsed.package === 'logos') {
      errors.push(`provides.events não pode declarar o evento canônico ${name} do namespace logos: (reservado ao kernel)`);
    } else if (parsed.package !== pkg) {
      errors.push(`provides.events não pode emitir o evento canônico ${name} do pacote ${parsed.package}`);
    }
  }
  const checkSubscription = (list: readonly string[] | undefined, label: string) => {
    for (const name of list ?? []) {
      if (!isCanonicalEventShape(name)) continue;
      if (!catalog.entryFor(name)) {
        errors.push(`${label} assina o evento canônico desconhecido ${name} (nenhum pacote instalado o emite)`);
      }
    }
  };
  for (const operation of ['publish', 'subscribe', 'transform', 'veto', 'request'] as const) {
    checkSubscription(contract.permissions.events[operation], `permissions.events.${operation}`);
  }
  return { ok: errors.length === 0, errors };
}
