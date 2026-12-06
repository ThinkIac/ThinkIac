// tests/event-envelope.test.ts — Envelope canônico de eventos do kernel.
//
// Teste de contrato da Fase 1 do Lógos (issue #81): o envelope que Tasks,
// Calendar e Flows já implementam duplicado nos três pacotes, agora definido
// uma só vez no kernel — com o catálogo dinâmico do perfil, a emissão dupla,
// o `$` em deny por padrão, o anti-loop e o dedupe por idempotencyKey.
//
// O kernel não define eventos de domínio: os 8 eventos abaixo são a
// *declaração dos pacotes*, registrada aqui via API pública
// (`registerDomainEvents`), como um pacote faria no manifesto ou no
// adaptador. Sem pacote instalado, o catálogo começa vazio.

import { beforeEach, describe, expect, it } from 'vitest';
import { AccessController } from '../src/kernel/access-controller';
import { runAsPackage } from '../src/kernel/authority-context';
import { EventBus } from '../src/kernel/bus';
import { eventReachAllowed } from '../src/kernel/event-call-policy';
import { Container } from '../src/kernel/container';
import {
  EVENT_ENVELOPE_VERSION,
  EventCatalog,
  EventDedupe,
  buildCanonicalEvent,
  buildEventCatalogFromContracts,
  buildExecutionFailedEvent,
  canonicalNameForLegacy,
  createEventCatalog,
  diffChangedFields,
  eventAction,
  fingerprint,
  getEventCatalog,
  idempotencyKeyFor,
  isCanonicalEnvelope,
  isCanonicalEventName,
  legacyNameForCanonical,
  matchesChangedFields,
  newCorrelationId,
  newEventId,
  normalizeActor,
  registerDomainEvents,
  resetEventCatalog,
  sealEventCatalog,
  shouldDeliverToFlow,
  validateCanonicalEvent,
  validateManifestEvents,
} from '../src/kernel/event-envelope';
import { normalizePackageContract } from '../src/kernel/package-contract';
import { validatePackageContract } from '../src/kernel/package-wiring';
import { makeWorkspace } from './helpers';

const task = {
  taskId: 'task_123',
  title: 'Revisar plano de deploy',
  status: 'todo',
  dueAt: '2026-12-05T14:30:00-03:00',
  assigneeId: 'person_1',
  projectId: 'proj_1',
};

/**
 * As declarações dos 8 eventos, como os pacotes as declaram (mesmos nomes,
 * mesmos campos obrigatórios e mesmos legados da Fase 1 — só mudou o dono:
 * antes, o kernel; agora, os pacotes). O teste registra via API pública.
 */
const THREE_PACKAGE_ENTRIES = {
  tasks: [
    { name: 'tasks:task.created', entity: 'task', action: 'created', legacy: 'tasks:created', data: ['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId'], optionalData: ['priority', 'calendarEventId', 'originFlowId'], description: 'Tarefa criada' },
    { name: 'tasks:task.updated', entity: 'task', action: 'updated', legacy: 'tasks:updated', data: ['taskId', 'changedFields', 'previous', 'current'], description: 'Campo do modelo compartilhado da tarefa mudou' },
    { name: 'tasks:task.completed', entity: 'task', action: 'completed', legacy: 'tasks:completed', data: ['taskId', 'title', 'completedAt', 'completedBy'], description: 'Tarefa concluída' },
    { name: 'tasks:task.deleted', entity: 'task', action: 'deleted', legacy: 'tasks:deleted', data: ['taskId', 'title'], description: 'Tarefa removida' },
  ],
  calendar: [
    { name: 'calendar:event.created', entity: 'event', action: 'created', legacy: 'calendar:created', data: ['eventId', 'title', 'startsAt', 'endsAt', 'attendeeIds'], optionalData: ['sourceTaskId'], description: 'Evento criado' },
    { name: 'calendar:event.updated', entity: 'event', action: 'updated', legacy: 'calendar:updated', data: ['eventId', 'changedFields', 'previous', 'current'], description: 'Horário, título ou participantes mudaram' },
    { name: 'calendar:event.deleted', entity: 'event', action: 'deleted', legacy: 'calendar:deleted', data: ['eventId', 'title'], description: 'Evento removido' },
  ],
  flows: [
    { name: 'flows:execution.failed', entity: 'execution', action: 'failed', legacy: null, data: ['flowId', 'executionId', 'error', 'correlationId'], description: 'Flow esgotou os retries', idempotencyTemplate: '{package}:{data.flowId}:{action}:{data.executionId}' },
  ],
};

/** Instala os 3 pacotes no catálogo (o perfil completo da especificação). */
function installThreePackages(catalog: EventCatalog = getEventCatalog()): EventCatalog {
  registerDomainEvents('tasks', [...THREE_PACKAGE_ENTRIES.tasks], catalog);
  registerDomainEvents('calendar', [...THREE_PACKAGE_ENTRIES.calendar], catalog);
  registerDomainEvents('flows', [...THREE_PACKAGE_ENTRIES.flows], catalog);
  return catalog;
}

// Cada teste parte do perfil completo (os 3 pacotes instalados), salvo os
// que constroem o próprio catálogo para provar o comportamento por perfil.
beforeEach(() => {
  resetEventCatalog();
  installThreePackages();
});

describe('catálogo dinâmico do perfil', () => {
  it('começa vazio: sem pacote instalado, nenhum evento existe', () => {
    const empty = createEventCatalog();
    expect(empty.size).toBe(0);
    expect(empty.entryFor('tasks:task.created')).toBeNull();
    expect(isCanonicalEventName('tasks:task.created', empty)).toBe(false);
    expect(() => buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'x', data: {} }, empty))
      .toThrow(/nenhum pacote instalado o declara/);
  });

  it('registrar os 3 pacotes monta os 8 eventos, nesta ordem', () => {
    expect(getEventCatalog().entries().map(entry => entry.name)).toEqual([
      'tasks:task.created', 'tasks:task.updated', 'tasks:task.completed', 'tasks:task.deleted',
      'calendar:event.created', 'calendar:event.updated', 'calendar:event.deleted',
      'flows:execution.failed',
    ]);
    expect(EVENT_ENVELOPE_VERSION).toBe(1);
  });

  it('deriva pacote/entidade/ação do nome e aponta o legado', () => {
    for (const entry of getEventCatalog().entries()) {
      expect(entry.name).toBe(`${entry.package}:${entry.entity}.${entry.action}`);
      expect(entry.data.length).toBeGreaterThan(0);
    }
    expect(legacyNameForCanonical('tasks:task.created')).toBe('tasks:created');
    expect(legacyNameForCanonical('calendar:event.deleted')).toBe('calendar:deleted');
    expect(legacyNameForCanonical('flows:execution.failed')).toBeNull();
  });

  it('mapeia os legados para os canônicos (incluindo calendar:cancelled)', () => {
    expect(canonicalNameForLegacy('tasks:created')).toBe('tasks:task.created');
    expect(canonicalNameForLegacy('tasks:completed')).toBe('tasks:task.completed');
    expect(canonicalNameForLegacy('calendar:updated')).toBe('calendar:event.updated');
    expect(canonicalNameForLegacy('calendar:cancelled')).toBe('calendar:event.deleted');
    expect(canonicalNameForLegacy('tasks:task.created')).toBeNull();
    expect(isCanonicalEventName('tasks:task.created')).toBe(true);
    expect(isCanonicalEventName('tasks:created')).toBe(false);
    expect(isCanonicalEventName('tasks:task.archived')).toBe(false);
    expect(eventAction('calendar:event.updated')).toBe('updated');
  });

  it('perfil sem Calendar não tem calendar:event.* — assinar é evento desconhecido', () => {
    const withoutCalendar = createEventCatalog();
    registerDomainEvents('tasks', [...THREE_PACKAGE_ENTRIES.tasks], withoutCalendar);
    registerDomainEvents('flows', [...THREE_PACKAGE_ENTRIES.flows], withoutCalendar);
    expect(withoutCalendar.entryFor('calendar:event.created')).toBeNull();
    expect(() => buildCanonicalEvent({ name: 'calendar:event.created', entityId: 'e', data: {} }, withoutCalendar))
      .toThrow(/nenhum pacote instalado o declara/);
    const flows = normalizePackageContract({
      name: 'flows', version: '1.0.0',
      runtime: {
        contractVersion: 1, mode: 'observe',
        provides: { events: ['flows:execution.failed'], eventSchemas: {} },
        permissions: { events: { subscribe: ['calendar:event.created'] } },
      },
    }).contract;
    expect(validateManifestEvents(flows, withoutCalendar).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('calendar:event.created')]));
  });

  it('pacote novo registra eventos sem mudar o kernel', () => {
    const catalog = createEventCatalog();
    registerDomainEvents('memory', [
      { name: 'memory:memory.created', entity: 'memory', action: 'created', legacy: null, data: ['memoryId', 'content'], description: 'Memória criada' },
    ], catalog);
    const event = buildCanonicalEvent({ name: 'memory:memory.created', entityId: 'm1', data: { memoryId: 'm1', content: 'x' } }, catalog);
    expect(event.source).toEqual({ package: 'memory', entityId: 'm1' });
    expect(validateCanonicalEvent(event, catalog)).toEqual({ ok: true, errors: [] });
  });

  it('registro conflitante lança, idêntico é no-op, após o selo registrar lança', () => {
    const catalog = createEventCatalog();
    registerDomainEvents('tasks', [...THREE_PACKAGE_ENTRIES.tasks], catalog);
    expect(() => registerDomainEvents('tasks', [
      { name: 'tasks:task.created', entity: 'task', action: 'created', legacy: null, data: ['other'], description: '' },
    ], catalog)).toThrow(/outra definição/);
    expect(() => registerDomainEvents('tasks', [THREE_PACKAGE_ENTRIES.tasks[0]], catalog)).not.toThrow();
    expect(() => registerDomainEvents('calendar', [
      { name: 'tasks:task.created', entity: 'task', action: 'created', legacy: 'tasks:created', data: ['taskId'], description: '' },
    ], catalog)).toThrow(/não bate com o pacote/);
    sealEventCatalog(catalog);
    expect(catalog.sealed).toBe(true);
    expect(() => registerDomainEvents('memory', [
      { name: 'memory:memory.created', entity: 'memory', action: 'created', legacy: null, data: ['memoryId'], description: '' },
    ], catalog)).toThrow(/selado/);
  });
});

describe('buildCanonicalEvent', () => {
  it('monta o envelope com todos os campos, versão 1 e chave de idempotência', () => {
    const event = buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { ...task } });
    expect(event.id).toMatch(/^evt_/);
    expect(newEventId()).toMatch(/^evt_/);
    expect(event.name).toBe('tasks:task.created');
    expect(event.version).toBe(1);
    expect(event.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(event.source).toEqual({ package: 'tasks', entityId: 'task_123' });
    expect(event.actor).toEqual({ type: 'user', id: 'user' });
    expect(event.correlationId).toMatch(/^corr_/);
    expect(newCorrelationId()).toMatch(/^corr_/);
    expect(event.idempotencyKey).toBe('tasks:task_123:created:1');
    expect(event.data).toEqual(task);
    expect(event.changedFields).toBeUndefined();
    expect(validateCanonicalEvent(event)).toEqual({ ok: true, errors: [] });
  });

  it('preserva correlationId, actor e occurredAt informados', () => {
    const event = buildCanonicalEvent({
      name: 'calendar:event.created', entityId: 'event_123',
      data: { eventId: 'event_123', title: 'Sync', startsAt: '2026-12-05T14:30:00-03:00', endsAt: '2026-12-05T15:30:00-03:00', attendeeIds: [] },
      correlationId: 'corr_abc', actor: { type: 'flow', id: 'flow_9' }, occurredAt: '2026-12-05T18:00:00-03:00',
    });
    expect(event.correlationId).toBe('corr_abc');
    expect(event.actor).toEqual({ type: 'flow', id: 'flow_9' });
    expect(event.occurredAt).toBe('2026-12-05T18:00:00-03:00');
    expect(event.idempotencyKey).toBe('calendar:event_123:created:1');
  });

  it('rejeita nome fora do catálogo, entityId e campos obrigatórios', () => {
    expect(() => buildCanonicalEvent({ name: 'tasks:task.archived', entityId: 'x', data: {} }))
      .toThrow(/nenhum pacote instalado o declara/);
    expect(() => buildCanonicalEvent({ name: 'tasks:task.created', entityId: '', data: { ...task } }))
      .toThrow(/entityId é obrigatório/);
    expect(() => buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { taskId: 'task_123' } }))
      .toThrow(/data\.title é obrigatório/);
    expect(() => buildCanonicalEvent({
      name: 'tasks:task.created', entityId: 'task_123', data: { ...task }, occurredAt: '2026-12-05 18:00:00',
    })).toThrow(/ISO 8601 com fuso/);
  });

  it('*.updated deriva changedFields de before/after e espelha no topo', () => {
    const before = { ...task };
    const after = { ...task, title: 'Novo título', dueAt: '2026-12-06T10:00:00-03:00' };
    expect(diffChangedFields(before, after)).toEqual(['dueAt', 'title']);
    const event = buildCanonicalEvent({
      name: 'tasks:task.updated', entityId: 'task_123',
      data: { taskId: 'task_123' }, before, after,
    });
    expect(event.data.changedFields).toEqual(['dueAt', 'title']);
    expect(event.changedFields).toEqual(['dueAt', 'title']);
    expect(event.data.previous).toEqual({ dueAt: '2026-12-05T14:30:00-03:00', title: 'Revisar plano de deploy' });
    expect(event.data.current).toEqual({ dueAt: '2026-12-06T10:00:00-03:00', title: 'Novo título' });
    expect(validateCanonicalEvent(event)).toEqual({ ok: true, errors: [] });
  });

  it('*.updated sem mudança no modelo compartilhado não é emitido', () => {
    expect(() => buildCanonicalEvent({
      name: 'tasks:task.updated', entityId: 'task_123',
      data: { taskId: 'task_123' }, before: { ...task }, after: { ...task },
    })).toThrow(/sem mudança no modelo compartilhado/);
    expect(() => buildCanonicalEvent({
      name: 'tasks:task.updated', entityId: 'task_123',
      data: { taskId: 'task_123', changedFields: [], previous: {}, current: {} },
    })).toThrow(/changedFields não vazio/);
  });

  it('*.completed e *.deleted levam o payload mínimo do catálogo', () => {
    const completed = buildCanonicalEvent({
      name: 'tasks:task.completed', entityId: 'task_123',
      data: { taskId: 'task_123', title: 'Revisar plano de deploy', completedAt: '2026-12-05T18:00:00-03:00', completedBy: 'person_1' },
      actor: { type: 'user', id: 'person_1' },
    });
    expect(completed.data.completedBy).toBe('person_1');
    expect(completed.idempotencyKey).toBe('tasks:task_123:completed:1');
    const deleted = buildCanonicalEvent({
      name: 'tasks:task.deleted', entityId: 'task_123',
      data: { taskId: 'task_123', title: 'Revisar plano de deploy' },
    });
    expect(deleted.data).toEqual({ taskId: 'task_123', title: 'Revisar plano de deploy' });
  });

  it('flows:execution.failed usa a chave do Flows, com executionId', () => {
    const event = buildExecutionFailedEvent({ flowId: 'flow_9', executionId: 'exec_1', error: 'timeout' });
    expect(event.name).toBe('flows:execution.failed');
    expect(event.source).toEqual({ package: 'flows', entityId: 'flow_9' });
    expect(event.actor).toEqual({ type: 'flow', id: 'flow_9' });
    expect(event.correlationId).toBe('corr_exec_1');
    expect(event.idempotencyKey).toBe('flows:flow_9:failed:exec_1');
    expect(event.data).toEqual({ flowId: 'flow_9', executionId: 'exec_1', error: 'timeout', correlationId: 'corr_exec_1' });
    expect(validateCanonicalEvent(event)).toEqual({ ok: true, errors: [] });
  });

  it('idempotencyKey aceita fingerprint (formato do Calendar para updated)', () => {
    expect(idempotencyKeyFor({ package: 'tasks', entityId: 'task_123', action: 'completed' })).toBe('tasks:task_123:completed:1');
    const fp = fingerprint({ title: 'Novo título' });
    expect(fp).toMatch(/^[0-9a-f]{12}$/);
    expect(fingerprint({ title: 'Novo título' })).toBe(fp);
    expect(fingerprint({ title: 'Outro' })).not.toBe(fp);
    expect(idempotencyKeyFor({ package: 'calendar', entityId: 'event_123', action: 'updated', fingerprint: fp }))
      .toBe(`calendar:event_123:updated:1:${fp}`);
  });
});

describe('normalizeActor', () => {
  it('preserva objeto, string vira user, originFlowId vira flow', () => {
    expect(normalizeActor({ type: 'agent', id: 'agent_1' })).toEqual({ type: 'agent', id: 'agent_1' });
    expect(normalizeActor({ type: 'flow', id: 'flow_9' })).toEqual({ type: 'flow', id: 'flow_9' });
    expect(normalizeActor({ id: 'person_1' })).toEqual({ type: 'user', id: 'person_1' });
    expect(normalizeActor('person_1')).toEqual({ type: 'user', id: 'person_1' });
    expect(normalizeActor(undefined, 'flow_9')).toEqual({ type: 'flow', id: 'flow_9' });
    expect(normalizeActor(undefined, undefined)).toEqual({ type: 'user', id: 'user' });
    expect(normalizeActor({ type: 'robot', id: 'r1' })).toEqual({ type: 'user', id: 'r1' });
  });
});

describe('validateCanonicalEvent', () => {
  it('aceita o envelope da Fase 1 dos pacotes (sem changedFields no topo)', () => {
    const tasksShaped = {
      id: 'evt_abc', name: 'tasks:task.updated', version: 1, occurredAt: '2026-12-05T18:00:00-03:00',
      source: { package: 'tasks', entityId: 'task_123' }, actor: { type: 'user', id: 'user' },
      correlationId: 'corr_abc', idempotencyKey: 'tasks:task_123:updated:1',
      data: { taskId: 'task_123', changedFields: ['title'], previous: { title: 'Antes' }, current: { title: 'Depois' } },
    };
    expect(isCanonicalEnvelope(tasksShaped)).toBe(true);
    expect(validateCanonicalEvent(tasksShaped)).toEqual({ ok: true, errors: [] });
  });

  it('rejeita nome fora do catálogo, versão, occurredAt sem fuso e chave errada', () => {
    const base = buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { ...task } });
    expect(validateCanonicalEvent({ ...base, name: 'tasks:task.archived' }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('não está no catálogo de eventos do perfil')]));
    expect(validateCanonicalEvent({ ...base, version: 2 }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('version precisa ser 1')]));
    expect(validateCanonicalEvent({ ...base, occurredAt: '2026-12-05T18:00:00' }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('ISO 8601 com fuso')]));
    expect(validateCanonicalEvent({ ...base, source: { package: 'calendar', entityId: 'task_123' } }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('source.package precisa ser tasks')]));
    expect(validateCanonicalEvent({ ...base, idempotencyKey: 'tasks:task_123:created:2' }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('idempotencyKey precisa ser tasks:task_123:created:1')]));
    expect(validateCanonicalEvent({ ...base, data: { taskId: 'task_123' } }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('data.title é obrigatório')]));
    expect(validateCanonicalEvent({ ...base, actor: { type: 'robot', id: 'r1' } }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('actor.type precisa ser')]));
  });

  it('rejeita updated sem changedFields e previous/current fora do que mudou', () => {
    const updated = buildCanonicalEvent({
      name: 'tasks:task.updated', entityId: 'task_123',
      data: { taskId: 'task_123' }, before: task, after: { ...task, title: 'Novo' },
    });
    expect(validateCanonicalEvent({ ...updated, data: { ...updated.data, changedFields: [] } }).ok).toBe(false);
    expect(validateCanonicalEvent({
      ...updated,
      data: { ...updated.data, previous: { title: 'Antes', status: 'todo' } },
    }).errors).toEqual(expect.arrayContaining([expect.stringContaining('data.previous precisa conter exatamente')]));
    expect(validateCanonicalEvent({ ...updated, changedFields: ['status'] }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('changedFields (topo) precisa espelhar')]));
    const created = buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { ...task } });
    expect(validateCanonicalEvent({ ...created, changedFields: ['title'] }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('changedFields só existe em *.updated')]));
  });
});

describe('anti-loop e filtro por changedFields', () => {
  it('evento do próprio flow não é reentregue (actor ou originFlowId)', () => {
    const own = buildCanonicalEvent({
      name: 'tasks:task.created', entityId: 'task_123', data: { ...task, originFlowId: 'flow_9' },
      actor: { type: 'flow', id: 'flow_9' },
    });
    expect(shouldDeliverToFlow(own, 'flow_9')).toBe(false);
    expect(shouldDeliverToFlow(own, 'flow_10')).toBe(true);
    const viaData = buildCanonicalEvent({
      name: 'tasks:task.created', entityId: 'task_123', data: { ...task, originFlowId: 'flow_9' },
    });
    expect(shouldDeliverToFlow(viaData, 'flow_9')).toBe(false);
    expect(shouldDeliverToFlow(viaData, null)).toBe(true);
    expect(shouldDeliverToFlow({ actor: { type: 'user', id: 'u1' } }, 'flow_9')).toBe(true);
  });

  it('gatilho com changedFields só reage quando o campo de interesse mudou', () => {
    const updated = buildCanonicalEvent({
      name: 'tasks:task.updated', entityId: 'task_123',
      data: { taskId: 'task_123' }, before: task, after: { ...task, dueAt: '2026-12-06T10:00:00-03:00' },
    });
    expect(matchesChangedFields(updated, ['dueAt'])).toBe(true);
    expect(matchesChangedFields(updated, ['title'])).toBe(false);
    expect(matchesChangedFields(updated, [])).toBe(true);
    const created = buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { ...task } });
    expect(matchesChangedFields(created, ['dueAt'])).toBe(true);
    expect(matchesChangedFields({ id: 'x' }, ['dueAt'])).toBe(true);
  });
});

describe('EventDedupe', () => {
  it('marca a primeira entrega e barra a reentrega, com limite FIFO', () => {
    const dedupe = new EventDedupe(3);
    expect(dedupe.mark('a')).toBe(true);
    expect(dedupe.mark('a')).toBe(false);
    expect(dedupe.has('a')).toBe(true);
    expect(dedupe.size).toBe(1);
    dedupe.mark('b');
    dedupe.mark('c');
    dedupe.mark('d');
    expect(dedupe.size).toBe(3);
    expect(dedupe.has('a')).toBe(false);
    expect(dedupe.has('d')).toBe(true);
  });
});

describe('validateManifestEvents', () => {
  function manifest(name: string, extraRuntime: Record<string, any> = {}) {
    return normalizePackageContract({
      name, version: '1.0.0',
      runtime: {
        contractVersion: 1, mode: 'observe',
        provides: { events: [], eventSchemas: {} },
        permissions: { events: { publish: [], subscribe: [], transform: [], veto: [], request: [] } },
        ...extraRuntime,
      },
    }).contract;
  }

  it('aceita emits próprios e subscribes a eventos de pacotes instalados', () => {
    const tasks = manifest('tasks', {
      provides: { events: ['tasks:task.created', 'tasks:task.updated', 'tasks:task.completed', 'tasks:task.deleted'] },
      permissions: { events: { publish: ['tasks:task.created'], subscribe: ['calendar:event.created'] } },
    });
    expect(validateManifestEvents(tasks)).toEqual({ ok: true, errors: [] });
  });

  it('declarar evento novo no próprio namespace é válido, não erro', () => {
    const memory = manifest('memory', { provides: { events: ['memory:memory.created'] } });
    expect(validateManifestEvents(memory)).toEqual({ ok: true, errors: [] });
  });

  it('rejeita subscrição a evento sem emissor, emits de outro pacote e namespace logos:', () => {
    const unknown = manifest('tasks', { permissions: { events: { subscribe: ['tasks:task.archived'] } } });
    expect(validateManifestEvents(unknown).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('tasks:task.archived')]));
    const foreign = manifest('calendar', { provides: { events: ['tasks:task.created'] } });
    expect(validateManifestEvents(foreign).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('não pode emitir')]));
    const reserved = manifest('tasks', { provides: { events: ['logos:runtime.started'] } });
    expect(validateManifestEvents(reserved).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('reservado ao kernel')]));
  });

  it('não valida nomes legados nem chamadas com ::', () => {
    const legacy = manifest('calendar', {
      provides: { events: ['calendar:created', 'calendar:updated'] },
      permissions: { events: { subscribe: ['tasks:created', 'tasks:updated'] } },
    });
    expect(validateManifestEvents(legacy)).toEqual({ ok: true, errors: [] });
  });

  it('nega o pacote no boot quando o manifesto é inválido', async () => {
    const ws = makeWorkspace('logos-event-envelope-manifest-');
    try {
      const container = new Container({ workspace: ws.root });
      const bad = {
        name: 'bad-pkg', version: '1.0.0',
        runtime: { contractVersion: 1, mode: 'observe', provides: { events: ['calendar:event.created'] } },
      };
      await expect(validatePackageContract(container, bad)).rejects.toThrow(/não pode emitir/);
      const good = {
        name: 'tasks', version: '1.0.0',
        runtime: {
          contractVersion: 1, mode: 'observe',
          provides: {
            events: ['tasks:task.created'],
            eventSchemas: {
              'tasks:task.created': {
                schemaVersion: 1, semantic: 'signal', dataClassification: 'internal',
                payloadSchema: { type: 'object', required: ['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId'], properties: { priority: {}, calendarEventId: {}, originFlowId: {} } },
              },
            },
          },
        },
      };
      await expect(validatePackageContract(container, good)).resolves.toMatchObject({ contract: expect.anything() });
    } finally {
      ws.cleanup();
    }
  });
});

describe('catálogo montado a partir dos manifestos (buildEventCatalogFromContracts)', () => {
  function schema(required: string[], optional: string[] = []) {
    return {
      schemaVersion: 1, semantic: 'signal', dataClassification: 'internal',
      payloadSchema: {
        type: 'object',
        required,
        properties: Object.fromEntries([...required, ...optional].map(field => [field, {}])),
      },
    };
  }

  function contractFor(name: string, events: string[], schemas: Record<string, any> = {}) {
    return normalizePackageContract({
      name, version: '1.0.0',
      runtime: {
        contractVersion: 1, mode: 'observe',
        provides: { events, eventSchemas: schemas },
        permissions: { events: { publish: [], subscribe: [], transform: [], veto: [], request: [] } },
      },
    }).contract;
  }

  it('monta e sela o catálogo com os eventos dos manifestos, com data e opcionais do schema', () => {
    const tasks = contractFor('tasks', ['tasks:task.created', 'tasks:task.updated'], {
      'tasks:task.created': schema(['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId'], ['priority']),
      'tasks:task.updated': schema(['taskId', 'changedFields', 'previous', 'current']),
    });
    const flows = contractFor('flows', ['flows:execution.failed'], {
      'flows:execution.failed': schema(['flowId', 'executionId', 'error', 'correlationId']),
    });
    const catalog = buildEventCatalogFromContracts([tasks, flows]);
    expect(catalog.sealed).toBe(true);
    expect(catalog.entries().map(entry => entry.name)).toEqual([
      'tasks:task.created', 'tasks:task.updated', 'flows:execution.failed',
    ]);
    expect(catalog.entryFor('tasks:task.created')?.data).toEqual(
      ['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId']);
    expect(catalog.entryFor('tasks:task.created')?.optionalData).toEqual(['priority']);
    expect(catalog.entryFor('tasks:task.created')?.legacy).toBe('tasks:created');
    // Evento por execução: a chave inclui o executionId (regra genérica).
    expect(catalog.entryFor('flows:execution.failed')?.idempotencyTemplate).toBe(
      '{package}:{data.flowId}:{action}:{data.executionId}');
    const failed = buildExecutionFailedEvent({ flowId: 'flow_9', executionId: 'exec_1', error: 'timeout' }, catalog);
    expect(failed.idempotencyKey).toBe('flows:flow_9:failed:exec_1');
    expect(validateCanonicalEvent(failed, catalog)).toEqual({ ok: true, errors: [] });
    // Perfil sem Calendar: nenhum evento dele no catálogo.
    expect(catalog.entryFor('calendar:event.created')).toBeNull();
  });

  it('sem eventSchemas, a entrada existe mas só valida a estrutura', () => {
    const tasks = contractFor('tasks', ['tasks:task.created']);
    const catalog = buildEventCatalogFromContracts([tasks]);
    expect(catalog.entryFor('tasks:task.created')?.data).toEqual([]);
    const event = buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'x', data: { anything: true } }, catalog);
    expect(validateCanonicalEvent(event, catalog)).toEqual({ ok: true, errors: [] });
  });
});

describe('EventBus.emitDual', () => {
  it('emite o legado com payload plano e depois o canônico com o envelope', async () => {
    const bus = new EventBus(() => {});
    const seen: Array<{ event: string; payload: any }> = [];
    bus.on('tasks:created', payload => { seen.push({ event: 'tasks:created', payload }); });
    bus.on('tasks:task.created', payload => { seen.push({ event: 'tasks:task.created', payload }); });
    const envelope = buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { ...task } });
    await bus.emitDual('tasks:created', envelope, { id: 'task_123', title: 'Revisar plano de deploy' });
    expect(seen.map(item => item.event)).toEqual(['tasks:created', 'tasks:task.created']);
    expect(seen[0].payload).toEqual({ id: 'task_123', title: 'Revisar plano de deploy' });
    expect(seen[1].payload).toBe(envelope);
  });

  it('emite só o canônico quando não há legado (flows:execution.failed)', async () => {
    const bus = new EventBus(() => {});
    const seen: string[] = [];
    bus.on('flows:execution.failed', () => { seen.push('failed'); });
    const envelope = buildExecutionFailedEvent({ flowId: 'flow_9', executionId: 'exec_1', error: 'timeout' });
    await bus.emitDual(null, envelope);
    expect(seen).toEqual(['failed']);
  });

  it('não emite nada com envelope inválido ou par legado/canônico trocado', async () => {
    const bus = new EventBus(() => {});
    let calls = 0;
    bus.on('tasks:created', () => { calls += 1; });
    bus.on('tasks:task.created', () => { calls += 1; });
    const invalid = { ...buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { ...task } }), version: 2 };
    await expect(bus.emitDual('tasks:created', invalid as any, {})).rejects.toThrow(/envelope canônico inválido/);
    const envelope = buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { ...task } });
    await expect(bus.emitDual('tasks:updated', envelope, {})).rejects.toThrow(/não corresponde ao evento canônico/);
    expect(calls).toBe(0);
  });

  it('com dedupe opt-in, a reentrega descarta as duas emissões', async () => {
    const bus = new EventBus(() => {});
    let calls = 0;
    bus.on('tasks:created', () => { calls += 1; });
    bus.on('tasks:task.created', () => { calls += 1; });
    const dedupe = new EventDedupe();
    const envelope = buildCanonicalEvent({ name: 'tasks:task.created', entityId: 'task_123', data: { ...task } });
    await bus.emitDual('tasks:created', envelope, {}, undefined, { dedupe });
    await bus.emitDual('tasks:created', envelope, {}, undefined, { dedupe });
    expect(calls).toBe(2);
  });
});

describe('$ em deny por padrão', () => {
  function dollarBus() {
    const manifests: Record<string, any> = {
      calendar: {
        name: 'calendar', version: '1.0.0',
        $: ['tasks:task.created'],
        runtime: {
          contractVersion: 1, mode: 'observe',
          provides: { events: ['calendar:event.created', 'calendar:event.updated', 'calendar:event.deleted'] },
          permissions: {
            events: {
              publish: ['calendar:event.created'],
              subscribe: ['tasks:task.created', 'tasks:task.updated'],
              transform: [], veto: [], request: [],
            },
          },
        },
      },
      tasks: { name: 'tasks', version: '1.0.0' },
    };
    const access = new AccessController(() => null);
    const bus = new EventBus(
      () => {}, access, null, null,
      principal => (principal.kind === 'package' && manifests[principal.id]
        ? normalizePackageContract(manifests[principal.id]).contract
        : null),
    );
    return { bus, access };
  }

  it('eventReachAllowed: próprio namespace, lista $ e manifesto; resto negado', () => {
    const { bus } = dollarBus();
    void bus;
    const calendar = normalizePackageContract({
      name: 'calendar', version: '1.0.0', $: ['tasks:task.created'],
      runtime: {
        contractVersion: 1, mode: 'observe',
        provides: { events: ['calendar:event.created'] },
        permissions: { events: { subscribe: ['tasks:task.updated'] } },
      },
    }).contract;
    expect(eventReachAllowed(calendar, 'calendar:event.created', 'publish')).toBe(true);
    expect(eventReachAllowed(calendar, 'calendar:*', 'subscribe')).toBe(true);
    expect(eventReachAllowed(calendar, 'tasks:task.created', 'subscribe')).toBe(true);
    expect(eventReachAllowed(calendar, 'tasks:task.updated', 'subscribe')).toBe(true);
    expect(eventReachAllowed(calendar, 'tasks:task.deleted', 'subscribe')).toBe(false);
    expect(eventReachAllowed(calendar, 'flows:execution.failed', 'subscribe')).toBe(false);
    expect(eventReachAllowed(calendar, 'tasks:*', 'subscribe')).toBe(false);
    expect(eventReachAllowed(calendar, '*', 'subscribe')).toBe(false);
    expect(eventReachAllowed(calendar, 'logos:ready', 'subscribe')).toBe(true);
    expect(eventReachAllowed(calendar, 'calendar:event.deleted', 'publish')).toBe(true);
  });

  it('pacote com $ publica e assina o próprio namespace e os nomes declarados', async () => {
    const { bus, access } = dollarBus();
    let hits = 0;
    await runAsPackage(access, 'calendar', async () => {
      bus.on('tasks:task.created', () => { hits += 1; });
      bus.on('calendar:event.created', () => { hits += 1; });
      bus.on('logos:ready', () => { hits += 1; });
    });
    await runAsPackage(access, 'calendar', () => bus.emit('calendar:event.created', {}));
    await runAsPackage(access, 'calendar', () => bus.emit('tasks:task.created', {}));
    expect(hits).toBe(2);
  });

  it('pacote com $ não publica nem assina evento estrangeiro não declarado', async () => {
    const { bus, access } = dollarBus();
    expect(() => runAsPackage(access, 'calendar', () => bus.on('flows:execution.failed', () => {})))
      .toThrow(/requires permission to call flows:execution.failed/);
    expect(bus.listeners('flows:execution.failed')).toHaveLength(0);
    await expect(runAsPackage(access, 'calendar', () => bus.emit('flows:execution.failed', {})))
      .rejects.toThrow(/requires permission to call flows:execution.failed/);
  });

  it('sem lista $ valem os legados: pacote sem $ publica e assina fora do namespace', async () => {
    const { bus, access } = dollarBus();
    let hits = 0;
    await runAsPackage(access, 'tasks', async () => {
      bus.on('calendar:event.created', () => { hits += 1; });
      await bus.emit('calendar:event.created', {});
    });
    expect(hits).toBe(1);
  });
});
