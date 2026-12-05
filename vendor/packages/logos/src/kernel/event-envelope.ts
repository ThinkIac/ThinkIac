// kernel/event-envelope.ts — Envelope canônico de eventos do Lógos.
//
// O contrato de eventos vive no kernel, definido uma só vez. Tasks, Calendar e
// Flows passam a apenas declarar o que emitem e o que assinam (Fase 3); até lá,
// este módulo é a cópia canônica da qual os três módulos duplicados da Fase 1
// (`tasks: lib/contract.js`, `calendar: lib/integration-envelope.js`,
// `flows: lib/event-contract.js`) foram copiados — e com a qual este módulo é
// compatível campo a campo, para que nenhum consumidor dos pacotes quebre.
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
// - `flows:execution.failed` usa `flows:<flowId>:failed:<executionId>` como
//   `idempotencyKey` (formato do Flows), e não `flows:<flowId>:failed:1`: uma
//   chave por flow colidiria entre execuções diferentes do mesmo flow.
// - `updated` aceita um fingerprint opcional na chave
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
}

export interface CanonicalEventValidation {
  ok: boolean;
  errors: string[];
}

/**
 * Catálogo selado (Fase 1): os 8 eventos já provados nos três pacotes. O
 * catálogo é congelado — estendê-lo é mudar o kernel, não um manifesto.
 * Nomes legados são depreciados gradualmente, nunca renomeados de uma vez.
 */
export const CANONICAL_EVENT_CATALOG: ReadonlyArray<Readonly<CanonicalCatalogEntry>> = Object.freeze([
  Object.freeze({
    name: 'tasks:task.created', package: 'tasks', entity: 'task', action: 'created',
    legacy: 'tasks:created',
    data: ['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId'],
    optionalData: ['priority', 'calendarEventId', 'originFlowId'],
    description: 'Tarefa criada',
  }),
  Object.freeze({
    name: 'tasks:task.updated', package: 'tasks', entity: 'task', action: 'updated',
    legacy: 'tasks:updated',
    data: ['taskId', 'changedFields', 'previous', 'current'],
    description: 'Campo do modelo compartilhado da tarefa mudou',
  }),
  Object.freeze({
    name: 'tasks:task.completed', package: 'tasks', entity: 'task', action: 'completed',
    legacy: 'tasks:completed',
    data: ['taskId', 'title', 'completedAt', 'completedBy'],
    description: 'Tarefa concluída',
  }),
  Object.freeze({
    name: 'tasks:task.deleted', package: 'tasks', entity: 'task', action: 'deleted',
    legacy: 'tasks:deleted',
    data: ['taskId', 'title'],
    description: 'Tarefa removida',
  }),
  Object.freeze({
    name: 'calendar:event.created', package: 'calendar', entity: 'event', action: 'created',
    legacy: 'calendar:created',
    data: ['eventId', 'title', 'startsAt', 'endsAt', 'attendeeIds'],
    optionalData: ['sourceTaskId'],
    description: 'Evento criado',
  }),
  Object.freeze({
    name: 'calendar:event.updated', package: 'calendar', entity: 'event', action: 'updated',
    legacy: 'calendar:updated',
    data: ['eventId', 'changedFields', 'previous', 'current'],
    description: 'Horário, título ou participantes mudaram',
  }),
  Object.freeze({
    name: 'calendar:event.deleted', package: 'calendar', entity: 'event', action: 'deleted',
    legacy: 'calendar:deleted',
    data: ['eventId', 'title'],
    description: 'Evento removido',
  }),
  Object.freeze({
    name: 'flows:execution.failed', package: 'flows', entity: 'execution', action: 'failed',
    legacy: null,
    data: ['flowId', 'executionId', 'error', 'correlationId'],
    description: 'Flow esgotou os retries',
  }),
]);

/** Nome legado → nome canônico. `calendar:cancelled` é tratado como deleção no catálogo (ver Flows). */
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

export function catalogEntryFor(name: string): Readonly<CanonicalCatalogEntry> | null {
  return CANONICAL_EVENT_CATALOG.find(entry => entry.name === name) ?? null;
}

export function isCanonicalEventName(name: unknown): name is string {
  return typeof name === 'string' && catalogEntryFor(name) !== null;
}

export function canonicalNameForLegacy(name: string): string | null {
  return LEGACY_EVENT_NAMES[name] ?? null;
}

export function legacyNameForCanonical(name: string): string | null {
  return catalogEntryFor(name)?.legacy ?? null;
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
 * reentregas. Não usar para `flows:execution.failed` — ver
 * `buildExecutionFailedEvent`.
 */
export function idempotencyKeyFor({ package: pkg, entityId, action, version = EVENT_ENVELOPE_VERSION, fingerprint: fp }: {
  package: string; entityId: string; action: string; version?: number; fingerprint?: string;
}): string {
  const base = `${pkg}:${entityId}:${action}:${version}`;
  return fp ? `${base}:${fp}` : base;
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
 * Validação estrutural do envelope + catálogo. Não exige que o envelope tenha
 * `changedFields` no topo (os pacotes da Fase 1 ainda não o emitem), mas
 * quando presente ele precisa espelhar `data.changedFields`.
 */
export function validateCanonicalEvent(value: unknown): CanonicalEventValidation {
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
  const entry = catalogEntryFor(envelope.name);
  if (!entry) {
    errors.push(`name ${envelope.name} não está no catálogo selado de eventos canônicos`);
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
  } else if (envelope.name === 'flows:execution.failed') {
    if (typeof envelope.data.flowId === 'string' && typeof envelope.data.executionId === 'string') {
      const expected = `flows:${envelope.data.flowId}:failed:${envelope.data.executionId}`;
      if (envelope.idempotencyKey !== expected) errors.push(`idempotencyKey de flows:execution.failed precisa ser ${expected}`);
    }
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
 * Monta o envelope canônico. O nome precisa estar no catálogo selado; `*.updated`
 * exige `changedFields` não vazio (derivado de `before`/`after` ou informado
 * em `data`); demais campos seguem o catálogo do evento.
 */
export function buildCanonicalEvent(input: BuildCanonicalEventInput): CanonicalEventEnvelope {
  const entry = catalogEntryFor(input.name);
  if (!entry) throw new TypeError(`[logos] evento canônico desconhecido: ${input.name} (não está no catálogo selado)`);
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
    idempotencyKey: input.idempotencyKey ?? (input.name === 'flows:execution.failed'
      ? `flows:${data.flowId}:failed:${data.executionId}`
      : idempotencyKeyFor({ package: entry.package, entityId: input.entityId, action: entry.action, fingerprint: input.fingerprint })),
    data,
  };
  if (isUpdated) envelope.changedFields = [...data.changedFields];
  return envelope;
}

/**
 * `flows:execution.failed` no formato exato do Flows: a chave carrega o
 * `executionId` (cada execução é única; `...:failed:1` por flow colidiria
 * entre execuções) e a `correlationId` padrão é `corr_<executionId>`.
 */
export function buildExecutionFailedEvent({ flowId, executionId, error, correlationId, occurredAt, actor }: {
  flowId: string; executionId: string; error: string; correlationId?: string; occurredAt?: string; actor?: unknown;
}): CanonicalEventEnvelope {
  const corr = correlationId ?? `corr_${executionId || 'unknown'}`;
  return buildCanonicalEvent({
    name: 'flows:execution.failed',
    entityId: String(flowId || ''),
    data: { flowId: String(flowId || ''), executionId: String(executionId || ''), error: String(error || 'erro desconhecido'), correlationId: corr },
    correlationId: corr,
    occurredAt,
    actor: actor ?? { type: 'flow', id: String(flowId || '') },
    idempotencyKey: `flows:${flowId || ''}:failed:${executionId || ''}`,
  });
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
 * Valida o manifesto de um pacote contra o catálogo selado (boot): todo nome
 * canônico declarado em `emits` (`provides.events`) ou `subscribes`
 * (`permissions.events.*`) precisa existir no catálogo, e `emits` canônicos
 * só existem no próprio namespace. Nomes legados não são validados —
 * depreciados, não removidos.
 */
export function validateManifestEvents(contract: PackageContractV1): CanonicalEventValidation {
  const errors: string[] = [];
  const pkg = contract.package.name;
  const checkList = (list: readonly string[] | undefined, label: string) => {
    for (const name of list ?? []) {
      if (!isCanonicalEventShape(name)) continue;
      if (!catalogEntryFor(name)) errors.push(`${label} declara o evento canônico desconhecido ${name} (fora do catálogo selado)`);
    }
  };
  checkList(contract.provides.events, 'provides.events');
  for (const operation of ['publish', 'subscribe', 'transform', 'veto', 'request'] as const) {
    checkList(contract.permissions.events[operation], `permissions.events.${operation}`);
  }
  for (const name of contract.provides.events ?? []) {
    if (!isCanonicalEventShape(name)) continue;
    const entry = catalogEntryFor(name);
    if (entry && entry.package !== pkg) {
      errors.push(`provides.events não pode emitir o evento canônico ${name} do pacote ${entry.package}`);
    }
  }
  return { ok: errors.length === 0, errors };
}
