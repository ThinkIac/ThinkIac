// tests/event-acceptance-phase4.test.ts — Aceite do Lógos, Fase 4 (#81).
//
// Critério da especificação (thinkiac-logos-governanca.pdf, § "Plano em cinco
// fases"): nenhum bypass entrega evento. Esta suíte é o teste de aceite no
// monorepo/CI — ela empilha os PRs #83 (envelope canônico no kernel) e #84
// (governança: aprovação uma vez/sempre, recibo v3) e só roda verde com os
// dois aplicados; sem eles os imports abaixo não resolvem (ver
// docs/event-acceptance.md).
//
// Bypasses testados (cada `it` falha se o evento for entregue sem aprovação):
//   (a) delegação — um flow agindo em nome de um pacote não herda aprovação
//       que o pacote não tem; entrega delegada sem recibo próprio é negada;
//   (b) mudança de manifest — pacote que muda o manifesto perde os recibos e
//       volta para aprovação em bloco antes de rodar;
//   (c) origem unverified — nunca recebe "sempre" (só "uma vez") e nunca é
//       promovida silenciosamente;
//   (d) "sempre" suprime prompts seguintes do mesmo escopo (par e pacote) e
//       revogar volta a bloquear;
//   (e) negação do `$` não pode ser superada por aprovação;
//   (f) ponta a ponta Tasks → Calendar → Flows com o envelope do kernel
//       (foco, preparo, falha), usando os adaptadores da Fase 3.
//
// Regressão incluída: o modo de falha do CI do PR #84 (governança desligada
// tem que continuar negando por autoridade estrita a montante, com
// AUTHORITY_DENIED — não EVENT_REQUEST_DENIED).
//
// O catálogo é dinâmico (PR #83): o kernel não define eventos — cada teste
// registra os 8 eventos dos 3 pacotes no `beforeEach` via
// `registerDomainEvents`, como um pacote faria no manifesto/adaptador.
// Sem pacote instalado, o catálogo começa vazio e `buildCanonicalEvent` /
// `validateCanonicalEvent` recusam os eventos.

import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AccessController } from '../src/kernel/access-controller';
import { runAsPackage } from '../src/kernel/authority-context';
import { EventBus } from '../src/kernel/bus';
import { Container } from '../src/kernel/container';
import { EventGovernance } from '../src/kernel/event-governance';
import { normalizePackageContract } from '../src/kernel/package-contract';
import {
  EventDedupe,
  buildCanonicalEvent,
  buildExecutionFailedEvent,
  catalogEntryFor,
  fingerprint,
  getEventCatalog,
  isCanonicalEnvelope,
  matchesChangedFields,
  registerDomainEvents,
  resetEventCatalog,
  shouldDeliverToFlow,
  validateCanonicalEvent,
} from '../src/kernel/event-envelope';
import { makeWorkspace } from './helpers';

const TASK = {
  taskId: 'task_123',
  title: 'Revisar plano de deploy',
  status: 'todo',
  dueAt: '2026-12-05T14:30:00-03:00',
  assigneeId: 'person_1',
  projectId: 'proj_1',
};

const FOCUS = {
  eventId: 'evt_cal_1',
  title: 'Foco: Revisar plano de deploy',
  startsAt: '2026-12-05T14:30:00-03:00',
  endsAt: '2026-12-05T15:30:00-03:00',
  attendeeIds: ['person_1'],
  sourceTaskId: 'task_123',
};

/** Prompt controlável: registra tudo o que foi perguntado e responde conforme o modo. */
function makePrompt() {
  const seen: any[] = [];
  let mode: 'pair' | 'package' | 'once' | 'deny' = 'pair';
  const prompt = (request: any): 'pair' | 'package' | 'once' | 'deny' => {
    seen.push(request);
    return mode;
  };
  return {
    prompt,
    seen,
    setMode(next: 'pair' | 'package' | 'once' | 'deny') { mode = next; },
    get count() { return seen.length; },
  };
}

function setup(prompt: any, extra: Record<string, any> = {}) {
  const ws = makeWorkspace('logos-event-acceptance-phase4-');
  ws.pkg('tasks', { 'package.json': JSON.stringify({ name: 'tasks', version: '1.0.0' }) });
  ws.pkg('calendar', { 'package.json': JSON.stringify({ name: 'calendar', version: '1.0.0' }) });
  ws.pkg('flows', { 'package.json': JSON.stringify({ name: 'flows', version: '1.0.0' }) });
  const container = new Container({ workspace: ws.root, eventGovernance: { enabled: true, prompt }, ...extra });
  return { ws, container };
}

function subscribe(container: Container, owner: string, pattern: string, handler: (payload: any) => any) {
  runAsPackage(container.authority, owner, () => container.bus.on(pattern, handler, { owner }));
}

async function emitAs(container: Container, from: string, event: string, payload: any = {}) {
  await runAsPackage(container.authority, from, () => container.bus.emit(event, payload));
}

function auditText(ws: { root: string }): string {
  return fs.readFileSync(path.join(ws.root, '.logos', 'event-governance', 'audit.jsonl'), 'utf8');
}

/** Manifestos de instalação dos três pacotes (Fase 2: aprovação em bloco). */
const TASKS_MANIFEST = {
  package: 'tasks',
  emits: ['tasks:task.created', 'tasks:task.updated', 'tasks:task.completed', 'tasks:task.deleted'],
  subscribes: ['calendar:event.created', 'calendar:event.updated', 'calendar:event.deleted'],
  tools: [] as string[],
};
const CALENDAR_MANIFEST = {
  package: 'calendar',
  emits: ['calendar:event.created', 'calendar:event.updated', 'calendar:event.deleted'],
  subscribes: ['tasks:task.created', 'tasks:task.updated', 'tasks:task.completed', 'tasks:task.deleted'],
  tools: [] as string[],
};
const FLOWS_MANIFEST = {
  package: 'flows',
  emits: ['flows:execution.failed'],
  subscribes: [
    'tasks:task.created', 'tasks:task.updated', 'tasks:task.completed',
    'calendar:event.created', 'calendar:event.deleted',
  ],
  tools: [] as string[],
};

function approveAllInstalls(container: Container) {
  for (const [manifest, identity] of [
    [TASKS_MANIFEST, 'sha256:gen-tasks-1'],
    [CALENDAR_MANIFEST, 'sha256:gen-calendar-1'],
    [FLOWS_MANIFEST, 'sha256:gen-flows-1'],
  ] as const) {
    container.eventGovernance.approveInstall(manifest, { grantedBy: 'joao', executionIdentity: identity });
  }
}

/**
 * As declarações dos 8 eventos, como os pacotes as declaram (mesmos nomes,
 * mesmos campos obrigatórios e mesmos legados da Fase 1 do #83 — só o dono
 * mudou: antes, o kernel; agora, os pacotes). O teste registra via API
 * pública (`registerDomainEvents`).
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
function installThreePackages(): void {
  registerDomainEvents('tasks', [...THREE_PACKAGE_ENTRIES.tasks]);
  registerDomainEvents('calendar', [...THREE_PACKAGE_ENTRIES.calendar]);
  registerDomainEvents('flows', [...THREE_PACKAGE_ENTRIES.flows]);
}

// Cada teste parte do perfil completo (os 3 pacotes instalados): o catálogo
// dinâmico do #83 substitui o CANONICAL_EVENT_CATALOG fixo removido.
beforeEach(() => {
  resetEventCatalog();
  installThreePackages();
});

describe('(a) bypass por delegação', () => {
  it('aprovação direta do pacote não cobre a entrega delegada: o flow precisa do recibo próprio', async () => {
    const recorder = makePrompt();
    const { ws, container } = setup(recorder.prompt);
    try {
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      container.eventGovernance.registerExecutionIdentity('flows', 'sha256:gen-flows-1', 'm-flows-1');
      container.eventGovernance.registerExecutionIdentity('calendar', 'sha256:gen-calendar-1', 'm-calendar-1');
      const calTaskCreated = { calls: 0 };
      const calEventCreated = { calls: 0 };
      const flowCalls = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calTaskCreated.calls++; });
      subscribe(container, 'calendar', 'calendar:event.created', () => { calEventCreated.calls++; });

      // 1. Entrega direta tasks → calendar: 1 prompt, recibo pair sem delegação.
      await emitAs(container, 'tasks', 'tasks:task.created', { taskId: 'task_123' });
      expect({ direct: calTaskCreated.calls, prompts: recorder.count }).toEqual({ direct: 1, prompts: 1 });
      expect(container.eventGovernance.list()).toHaveLength(1);
      expect(container.eventGovernance.list()[0]).toMatchObject({
        scope: 'pair', event: 'tasks:task.created',
        sourcePackage: 'tasks', targetPackage: 'calendar',
      });
      // Recibo direto: sem cadeia de delegação amarrada.
      expect(container.eventGovernance.list()[0].delegationHash).toBeUndefined();

      // 2. O flow assina tasks:task.created; ao disparar, ele emite
      // calendar:event.created em nome do tasks. A entrega delegada precisa
      // de recibo próprio: o recibo direto acima NÃO pode cobri-la.
      subscribe(container, 'flows', 'tasks:task.created', () => {
        flowCalls.calls++;
        // O handler devolve a promise: o bus aguarda a entrega delegada
        // antes de considerar a entrega original concluída.
        return runAsPackage(container.authority, 'flows', () =>
          container.bus.emit('calendar:event.created', { eventId: 'evt_cal_1' }));
      });
      await emitAs(container, 'tasks', 'tasks:task.created', { taskId: 'task_123' });
      // Prompts: tasks→flows (pair, direto) + flows→calendar (pair, delegado)
      // + tasks→calendar para calendar:event.created (pair, delegado). A
      // entrega direta tasks→calendar reusa o recibo do passo 1.
      expect({ direct: calTaskCreated.calls, flow: flowCalls.calls, delegated: calEventCreated.calls, prompts: recorder.count })
        .toEqual({ direct: 2, flow: 1, delegated: 1, prompts: 4 });
      const pairs = container.eventGovernance.list().filter(receipt => receipt.scope === 'pair');
      expect(pairs).toHaveLength(4);
      expect(pairs.filter(receipt => receipt.delegationHash)).toHaveLength(2);
      expect(pairs.filter(receipt => !receipt.delegationHash)).toHaveLength(2);

      // 3. Terceira entrega idêntica reusa os 4 recibos: nenhum prompt novo.
      await emitAs(container, 'tasks', 'tasks:task.created', { taskId: 'task_123' });
      expect({ direct: calTaskCreated.calls, flow: flowCalls.calls, delegated: calEventCreated.calls, prompts: recorder.count })
        .toEqual({ direct: 3, flow: 2, delegated: 2, prompts: 4 });
    } finally { ws.cleanup(); }
  });

  it('entrega delegada sem recibo próprio é negada — e a aprovação direta sobrevive à negação', async () => {
    const seen: any[] = [];
    let prompts = 0;
    const { ws, container } = setup((request: any) => {
      prompts++;
      seen.push(request);
      // Direto aprova sempre; delegado nega sempre.
      return request.delegation ? 'deny' : 'pair';
    });
    try {
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      container.eventGovernance.registerExecutionIdentity('flows', 'sha256:gen-flows-1', 'm-flows-1');
      const calTaskCreated = { calls: 0 };
      const calEventCreated = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calTaskCreated.calls++; });
      subscribe(container, 'calendar', 'calendar:event.created', () => { calEventCreated.calls++; });
      subscribe(container, 'flows', 'tasks:task.created', () => {
        // O handler devolve a promise: o bus aguarda a entrega delegada
        // antes de considerar a entrega original concluída.
        return runAsPackage(container.authority, 'flows', () =>
          container.bus.emit('calendar:event.created', { eventId: 'evt_cal_1' }));
      });

      // Direta funciona (1 prompt, pair) + o flow é acionado (1 prompt,
      // pair tasks→flows) + a entrega delegada é negada (1 prompt, deny).
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ direct: calTaskCreated.calls, delegated: calEventCreated.calls, prompts }).toEqual({ direct: 1, delegated: 0, prompts: 3 });
      // A segunda entrega dispara o flow, que tenta a entrega delegada e é negado de novo.
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ direct: calTaskCreated.calls, delegated: calEventCreated.calls, prompts }).toEqual({ direct: 2, delegated: 0, prompts: 4 });
      // A negação foi auditada (sem payload) e o pedido delegado foi registrado.
      expect(auditText(ws)).toContain('"choice":"deny"');
      expect(seen.some(request => request.delegation && request.event === 'calendar:event.created')).toBe(true);
      // A aprovação direta continua válida: entrega direta não pede de novo.
      const before = prompts;
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ direct: calTaskCreated.calls, delegated: calEventCreated.calls, newPrompts: prompts - before })
        .toEqual({ direct: 3, delegated: 0, newPrompts: 1 });
    } finally { ws.cleanup(); }
  });
});

describe('(b) bypass por mudança de manifest', () => {
  it('manifesto aprovado cobre o evento; evento novo pede; manifesto novo invalida o antigo', async () => {
    const recorder = makePrompt();
    const { ws, container } = setup(recorder.prompt);
    try {
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      container.eventGovernance.registerExecutionIdentity('calendar', 'sha256:gen-calendar-1', 'm-calendar-1');
      const calls = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calls.calls++; });
      subscribe(container, 'calendar', 'tasks:task.updated', () => { calls.calls++; });
      subscribe(container, 'calendar', 'tasks:task.completed', () => { calls.calls++; });

      const first = container.eventGovernance.approveInstall(
        { package: 'tasks', emits: ['tasks:task.created'], subscribes: [], tools: [] },
        { grantedBy: 'joao', executionIdentity: 'sha256:gen-tasks-1' },
      );
      expect(container.eventGovernance.isManifestApproved('tasks', first.manifestHash)).toBe(true);
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 1, prompts: 0 });

      // Evento novo, fora do manifesto aprovado: um prompt, com as 4 opções.
      await emitAs(container, 'tasks', 'tasks:task.updated', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 2, prompts: 1 });
      expect(recorder.seen[0]).toMatchObject({ suggestedScope: 'pair', verified: true });

      // Manifesto novo (outro evento, outra geração): a aprovação antiga cai
      // e o evento antigo volta a pedir — antes de rodar.
      container.eventGovernance.approveInstall(
        { package: 'tasks', emits: ['tasks:task.completed'], subscribes: [], tools: [] },
        { grantedBy: 'joao', executionIdentity: 'sha256:gen-tasks-2' },
      );
      expect(container.eventGovernance.isManifestApproved('tasks', first.manifestHash)).toBe(false);
      expect(container.eventGovernance.listManifestApprovals()[0].revokedAt).not.toBeNull();
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 3, prompts: 2 });
      // O evento do manifesto novo sai sem prompt.
      await emitAs(container, 'tasks', 'tasks:task.completed', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 4, prompts: 2 });
    } finally { ws.cleanup(); }
  });

  it('recibo pair amarrado ao manifesto antigo não vale depois da mudança de manifesto', async () => {
    const recorder = makePrompt();
    const { ws, container } = setup(recorder.prompt);
    try {
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      const calls = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calls.calls++; });
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 1, prompts: 1 });
      const [receipt] = container.eventGovernance.list();
      expect(receipt).toMatchObject({ scope: 'pair', manifestHash: 'm-tasks-1' });

      // Troca de manifesto (nova geração, novo hash): o recibo antigo morre.
      container.eventGovernance.approveInstall(
        { package: 'tasks', emits: ['tasks:task.completed'], subscribes: [], tools: [] },
        { grantedBy: 'joao', executionIdentity: 'sha256:gen-tasks-2' },
      );
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 2, prompts: 2 });
      // O recibo novo amarra o manifesto novo.
      const latest = container.eventGovernance.list().at(-1)!;
      expect(latest.manifestHash).not.toBe('m-tasks-1');
      expect(latest.executionIdentity).toBe('sha256:gen-tasks-2');
    } finally { ws.cleanup(); }
  });

  it('depois da mudança de manifesto, sem nova aprovação em bloco nada roda', async () => {
    const recorder = makePrompt();
    const { ws, container } = setup(recorder.prompt);
    try {
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      const calls = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calls.calls++; });
      container.eventGovernance.approveInstall(
        { package: 'tasks', emits: ['tasks:task.created'], subscribes: [], tools: [] },
        { grantedBy: 'joao', executionIdentity: 'sha256:gen-tasks-1' },
      );
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 1, prompts: 0 });
      container.eventGovernance.approveInstall(
        { package: 'tasks', emits: ['tasks:task.completed'], subscribes: [], tools: [] },
        { grantedBy: 'joao', executionIdentity: 'sha256:gen-tasks-2' },
      );
      recorder.setMode('deny');
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 1, prompts: 1 });
    } finally { ws.cleanup(); }
  });
});

describe('(c) bypass por origem unverified', () => {
  it('escolha "sempre" de origem unverified vale uma vez, com rebaixamento auditado e sem payload', async () => {
    const recorder = makePrompt();
    recorder.setMode('package');
    const { ws, container } = setup(recorder.prompt);
    try {
      const calls = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calls.calls++; });
      expect(recorder.seen).toHaveLength(0);
      await emitAs(container, 'tasks', 'tasks:task.created', { title: 's3cr3t-value' });
      await emitAs(container, 'tasks', 'tasks:task.created', { title: 's3cr3t-value' });
      // Duas entregas, dois prompts: o "sempre" não pegou.
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 2, prompts: 2 });
      expect(recorder.seen[0]).toMatchObject({ verified: false, suggestedScope: 'pair' });
      for (const receipt of container.eventGovernance.list()) {
        expect(receipt).toMatchObject({ receiptVersion: 3, scope: 'once', executionIdentity: 'unverified' });
      }
      const audit = auditText(ws);
      expect(audit).toContain('unverified-source');
      expect(audit).toContain('requestedScope');
      expect(audit).not.toContain('s3cr3t-value');
      // approve() direto também recusa "sempre" para origem unverified.
      const request = container.eventGovernance.createRequest({
        event: 'tasks:task.created', source: 'tasks', sourceIntegrity: 'unverified',
        target: 'calendar', operation: 'emit', payload: {}, flowId: null,
      });
      expect(() => container.eventGovernance.approve(request, 'pair')).toThrow(/verified executable generation/);
      expect(() => container.eventGovernance.approve(request, 'package')).toThrow(/verified executable generation/);
    } finally { ws.cleanup(); }
  });

  it('origem verificada depois não promove os recibos once antigos', async () => {
    const recorder = makePrompt();
    recorder.setMode('pair');
    const { ws, container } = setup(recorder.prompt);
    try {
      const calls = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calls.calls++; });
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 2, prompts: 2 });
      expect(container.eventGovernance.list().every(r => r.scope === 'once')).toBe(true);

      // O carregador passa a apresentar identidade verificável.
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      // Só a terceira entrega pediu (e gerou o pair verificado); a quarta reusou.
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 4, prompts: 3 });
      const receipts = container.eventGovernance.list();
      expect(receipts.filter(r => r.scope === 'once')).toHaveLength(2);
      expect(receipts.filter(r => r.scope === 'pair')).toHaveLength(1);
      expect(receipts.find(r => r.scope === 'pair')).toMatchObject({ executionIdentity: 'sha256:gen-tasks-1' });
    } finally { ws.cleanup(); }
  });
});

describe('(d) "sempre" suprime prompts e revogar volta a bloquear', () => {
  it('pair vale para o mesmo evento + origem + destino + operação; outra operação pede de novo', async () => {
    const recorder = makePrompt();
    const { ws, container } = setup(recorder.prompt);
    try {
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      const calls = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calls.calls++; });
      const isText = (value: unknown): value is string => typeof value === 'string';
      container.bus.provide('calendar::read:thing', { input: isText, output: isText }, () => 'ok', { owner: 'calendar' });
      const call = () => runAsPackage(container.authority, 'tasks', () => container.bus.request('calendar::read:thing', 'x'));
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 2, prompts: 1 });
      // requestResponse é outra operação: o recibo pair de emit não cobre.
      await expect(call()).resolves.toBe('ok');
      await expect(call()).resolves.toBe('ok');
      expect(recorder.count).toBe(2);
      const ops = container.eventGovernance.list().map(r => r.operation).sort();
      expect(ops).toEqual(['emit', 'request']);
    } finally { ws.cleanup(); }
  });

  it('package vale para outro evento do mesmo par; revogar volta a bloquear; recibo sobrevive a reinício', async () => {
    const recorder = makePrompt();
    recorder.setMode('package');
    const { ws, container } = setup(recorder.prompt);
    try {
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      const calls = { calls: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { calls.calls++; });
      subscribe(container, 'calendar', 'tasks:task.updated', () => { calls.calls++; });
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      await emitAs(container, 'tasks', 'tasks:task.updated', {});
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 3, prompts: 1 });
      const [receipt] = container.eventGovernance.list();
      expect(receipt).toMatchObject({ scope: 'package', operation: 'emit' });
      expect(container.eventGovernance.verify(receipt)).toBe(true);

      // Revogar: a próxima entrega pede de novo — e negada, não entrega.
      expect(container.eventGovernance.revoke(receipt.receiptId, 'joao')).toBe(true);
      expect(container.eventGovernance.listApprovals()[0]).toMatchObject({ active: false, scope: 'package' });
      expect(typeof container.eventGovernance.listApprovals()[0].revokedAt).toBe('string');
      recorder.setMode('deny');
      await emitAs(container, 'tasks', 'tasks:task.created', {});
      expect({ calls: calls.calls, prompts: recorder.count }).toEqual({ calls: 3, prompts: 2 });

      // Nova instância no mesmo workspace reusa o recibo válido de outro
      // pacote (aqui: o de request, criado abaixo) — persistência em disco.
      recorder.setMode('pair');
      const isText = (value: unknown): value is string => typeof value === 'string';
      container.bus.provide('calendar::read:thing', { input: isText, output: isText }, () => 'ok', { owner: 'calendar' });
      await runAsPackage(container.authority, 'tasks', () => container.bus.request('calendar::read:thing', 'x'));
      const promptsBefore = recorder.count;
      const container2 = new Container({ workspace: ws.root, eventGovernance: { enabled: true, prompt: recorder.prompt } });
      // A segunda instância precisa da mesma identidade verificável (o
      // recibo amarra identidade + manifesto) e do mesmo provider no bus
      // dela — o que é compartilhado é o store em disco, não o bus.
      container2.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      container2.bus.provide('calendar::read:thing', { input: isText, output: isText }, () => 'ok', { owner: 'calendar' });
      const answer = await runAsPackage(container2.authority, 'tasks', () => container2.bus.request('calendar::read:thing', 'x'));
      expect(answer).toBe('ok');
      expect(recorder.count).toBe(promptsBefore);
      expect(container2.eventGovernance.list().some(r => r.receiptId === container.eventGovernance.list().find(x => x.operation === 'request')!.receiptId)).toBe(true);
    } finally { ws.cleanup(); }
  });
});

describe('(e) negação do $ não é superada por aprovação', () => {
  function dollarSetup() {
    const ws = makeWorkspace('logos-event-acceptance-dollar-');
    const recorder = makePrompt();
    const governance = new EventGovernance(
      { enabled: true, prompt: recorder.prompt, dataDir: path.join(ws.root, '.logos', 'event-governance') },
      ws.root,
    );
    const manifests: Record<string, any> = {
      tasks: {
        name: 'tasks', version: '1.0.0',
        $: ['tasks:task.created'],
        runtime: {
          contractVersion: 1, mode: 'observe',
          provides: { events: ['tasks:task.created', 'tasks:task.updated', 'tasks:task.completed', 'tasks:task.deleted'] },
          permissions: {
            events: {
              publish: ['tasks:task.created'],
              // O tasks não assina nada fora do próprio namespace: assinar
              // calendar:event.created tem que ser negado pelo `$`.
              subscribe: [],
              transform: [], veto: [], request: [],
            },
          },
        },
      },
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
    };
    const access = new AccessController(() => null);
    const bus = new EventBus(
      () => {}, access, null, governance,
      principal => (principal.kind === 'package' && manifests[principal.id]
        ? normalizePackageContract(manifests[principal.id]).contract
        : null),
    );
    return { ws, recorder, governance, access, bus };
  }

  it('publicar e assinar fora do $ lança — mesmo com aprovação pair pré-concedida', async () => {
    const { ws, recorder, governance, access, bus } = dollarSetup();
    try {
      governance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      governance.registerExecutionIdentity('calendar', 'sha256:gen-calendar-1', 'm-calendar-1');
      const hits = { calls: 0 };
      await runAsPackage(access, 'calendar', () => bus.on('tasks:task.created', () => { hits.calls++; }, { owner: 'calendar' }));

      // Controle positivo: o próprio namespace sai com 1 prompt e entrega.
      await runAsPackage(access, 'tasks', () => bus.emit('tasks:task.created', {}));
      expect({ hits: hits.calls, prompts: recorder.count }).toEqual({ hits: 1, prompts: 1 });

      // Assinar evento estrangeiro fora do $: lança no registro, sem prompt.
      expect(() => runAsPackage(access, 'tasks', () => bus.on('calendar:event.created', () => {}, { owner: 'tasks' })))
        .toThrow(/requires permission to call calendar:event.created/);
      expect(bus.listeners('calendar:event.created')).toHaveLength(0);
      expect(recorder.count).toBe(1);

      // Publicar evento estrangeiro fora do $: rejeita, sem prompt.
      await expect(runAsPackage(access, 'tasks', () => bus.emit('calendar:event.created', {})))
        .rejects.toThrow(/requires permission to call calendar:event.created/);
      expect(recorder.count).toBe(1);

      // Nem uma aprovação pair pré-concedida pela governança supera o `$`:
      // o piso é a negação, não a aprovação.
      const request = governance.createRequest({
        event: 'calendar:event.created', source: 'tasks', sourceIntegrity: 'sha256:gen-tasks-1',
        target: 'calendar', operation: 'emit', payload: {}, flowId: null,
      });
      const receipt = governance.approve(request, 'pair');
      expect(receipt).toMatchObject({ scope: 'pair', event: 'calendar:event.created' });
      await expect(runAsPackage(access, 'tasks', () => bus.emit('calendar:event.created', {})))
        .rejects.toThrow(/requires permission to call calendar:event.created/);
      expect(recorder.count).toBe(1);
      expect(hits.calls).toBe(1);
    } finally { ws.cleanup(); }
  });
});

describe('(f) ponta a ponta Tasks → Calendar → Flows', () => {
  /** Espelha `shouldDeliver` de lib/kernel-events.js (Flows, Fase 3): compõe os predicados do kernel. */
  function shouldDeliverLikeFlowsAdapter(
    workflow: { id: string; trigger?: { changedFields?: string[] } } | null,
    payload: unknown,
  ): boolean {
    if (!isCanonicalEnvelope(payload)) return true;
    if (workflow?.id && !shouldDeliverToFlow(payload, workflow.id)) return false;
    const wanted = workflow?.trigger?.changedFields ?? [];
    if (wanted.length && typeof (payload as any).name === 'string' && (payload as any).name.endsWith('.updated')) {
      return matchesChangedFields(payload, wanted);
    }
    return true;
  }

  it('foco: task criada → bloqueio de foco no Calendar → Flow notificado, com correlationId preservado', async () => {
    const recorder = makePrompt();
    const { ws, container } = setup(recorder.prompt);
    try {
      approveAllInstalls(container);
      const seen = { legacy: 0, focus: 0, flowNotified: 0, flowTask: 0 };
      const correlations: string[] = [];

      subscribe(container, 'calendar', 'tasks:task.created', async (envelope: any) => {
        expect(validateCanonicalEvent(envelope).ok).toBe(true);
        expect(envelope).toMatchObject({
          name: 'tasks:task.created',
          source: { package: 'tasks', entityId: 'task_123' },
          idempotencyKey: 'tasks:task_123:created:1',
        });
        correlations.push(envelope.correlationId);
        // Bloqueio de foco: o Calendar emite calendar:event.created com a
        // mesma correlationId do fato que o originou.
        const focus = buildCanonicalEvent({
          name: 'calendar:event.created',
          entityId: FOCUS.eventId,
          data: { ...FOCUS },
          correlationId: envelope.correlationId,
          actor: { type: 'user', id: 'person_1' },
        });
        expect(validateCanonicalEvent(focus).ok).toBe(true);
        seen.focus++;
        await runAsPackage(container.authority, 'calendar', () => container.bus.emit(focus.name, focus));
      });
      subscribe(container, 'flows', 'calendar:event.created', (envelope: any) => {
        expect(validateCanonicalEvent(envelope).ok).toBe(true);
        expect(envelope.correlationId).toBe(correlations[0]);
        expect(envelope.data.sourceTaskId).toBe('task_123');
        seen.flowNotified++;
      });
      subscribe(container, 'flows', 'tasks:task.created', () => { seen.flowTask++; });

      const created = buildCanonicalEvent({
        name: 'tasks:task.created',
        entityId: TASK.taskId,
        data: { ...TASK },
        actor: { type: 'user', id: 'person_1' },
      });
      await runAsPackage(container.authority, 'tasks', () => container.bus.emit(created.name, created));
      expect(seen).toEqual({ legacy: 0, focus: 1, flowNotified: 1, flowTask: 1 });
      // A cadeia inteira saiu só com as aprovações de instalação: zero prompts.
      expect(recorder.count).toBe(0);
      expect(correlations[0].startsWith('corr_')).toBe(true);
    } finally { ws.cleanup(); }
  });

  it('emissão dupla: legado primeiro, canônico depois; envelope inválido não emite nada', async () => {
    const recorder = makePrompt();
    const { ws, container } = setup(recorder.prompt);
    try {
      container.eventGovernance.registerExecutionIdentity('tasks', 'sha256:gen-tasks-1', 'm-tasks-1');
      const order: string[] = [];
      subscribe(container, 'calendar', 'tasks:created', (payload: any) => {
        expect(isCanonicalEnvelope(payload)).toBe(false);
        expect(payload).toMatchObject({ taskId: 'task_123', title: TASK.title });
        order.push('legacy');
      });
      subscribe(container, 'calendar', 'tasks:task.created', (envelope: any) => {
        expect(validateCanonicalEvent(envelope).ok).toBe(true);
        order.push('canonical');
      });
      const created = buildCanonicalEvent({
        name: 'tasks:task.created', entityId: TASK.taskId, data: { ...TASK },
      });
      await runAsPackage(container.authority, 'tasks', () =>
        container.bus.emitDual('tasks:created', created, { ...TASK }));
      expect(order).toEqual(['legacy', 'canonical']);
      expect(recorder.count).toBe(2);
      // Segunda emissão dupla reusa os dois recibos pair (legado e canônico).
      await runAsPackage(container.authority, 'tasks', () =>
        container.bus.emitDual('tasks:created', created, { ...TASK }));
      expect(order).toEqual(['legacy', 'canonical', 'legacy', 'canonical']);
      expect(recorder.count).toBe(2);

      const invalid = { ...created, name: 'tasks:task.archived' };
      await expect(runAsPackage(container.authority, 'tasks', () =>
        container.bus.emitDual('tasks:created', invalid as any, { ...TASK }))).rejects.toThrow(/envelope canônico inválido/);
      expect(order).toHaveLength(4);
    } finally { ws.cleanup(); }
  });

  it('preparo e falha: updated filtra por changedFields, completed remove o foco, failed audita', async () => {
    const recorder = makePrompt();
    const { ws, container } = setup(recorder.prompt);
    try {
      approveAllInstalls(container);
      const seen = { updatedDue: 0, updatedTitle: 0, focusRemoved: 0, deletedSeen: 0 };
      const flowFocus = { id: 'flow-focus', trigger: { changedFields: ['dueAt'] } };

      subscribe(container, 'calendar', 'tasks:task.updated', async (envelope: any) => {
        expect(envelope.changedFields).toEqual(envelope.data.changedFields);
        // Preparo: só reage quando o campo de interesse mudou.
        if (shouldDeliverLikeFlowsAdapter(flowFocus, envelope)) seen.updatedDue++;
        if (shouldDeliverLikeFlowsAdapter({ id: 'flow-focus', trigger: { changedFields: ['title'] } }, envelope)) seen.updatedTitle++;
      });
      subscribe(container, 'calendar', 'tasks:task.completed', async () => {
        seen.focusRemoved++;
        const deleted = buildCanonicalEvent({
          name: 'calendar:event.deleted', entityId: FOCUS.eventId,
          data: { eventId: FOCUS.eventId, title: FOCUS.title },
        });
        await runAsPackage(container.authority, 'calendar', () => container.bus.emit(deleted.name, deleted));
      });
      subscribe(container, 'flows', 'calendar:event.deleted', () => { seen.deletedSeen++; });
      const audit: any[] = [];
      subscribe(container, 'tasks', 'flows:execution.failed', (envelope: any) => { audit.push(envelope); });

      // updated sem mudança no modelo compartilhado não é emitido.
      expect(() => buildCanonicalEvent({
        name: 'tasks:task.updated', entityId: TASK.taskId, data: { taskId: TASK.taskId },
        before: { title: 'A' }, after: { title: 'A' },
      })).toThrow(/sem mudança/);

      // updated com mudança só no título: o gatilho de dueAt não dispara.
      const updated = buildCanonicalEvent({
        name: 'tasks:task.updated', entityId: TASK.taskId, data: { taskId: TASK.taskId },
        before: { title: 'A', dueAt: '2026-12-05T14:30:00-03:00' },
        after: { title: 'B', dueAt: '2026-12-05T14:30:00-03:00' },
      });
      expect(updated.changedFields).toEqual(['title']);
      expect(updated.data.previous).toEqual({ title: 'A' });
      expect(updated.data.current).toEqual({ title: 'B' });
      await runAsPackage(container.authority, 'tasks', () => container.bus.emit(updated.name, updated));
      expect({ due: seen.updatedDue, title: seen.updatedTitle }).toEqual({ due: 0, title: 1 });

      // Anti-loop: evento emitido pelo próprio flow não volta para ele.
      const ownEvent = buildCanonicalEvent({
        name: 'tasks:task.created', entityId: TASK.taskId, data: { ...TASK },
        actor: { type: 'flow', id: 'flow-focus' },
      });
      expect(shouldDeliverToFlow(ownEvent, 'flow-focus')).toBe(false);
      expect(shouldDeliverLikeFlowsAdapter(flowFocus, ownEvent)).toBe(false);

      // Dedupe do consumidor: a mesma idempotencyKey só entrega uma vez.
      const dedupe = new EventDedupe();
      expect(dedupe.mark(updated.idempotencyKey)).toBe(true);
      expect(dedupe.mark(updated.idempotencyKey)).toBe(false);

      // completed → foco futuro removido → Flows notificado da remoção.
      const completed = buildCanonicalEvent({
        name: 'tasks:task.completed', entityId: TASK.taskId,
        data: { taskId: TASK.taskId, title: TASK.title, completedAt: '2026-12-05T15:00:00-03:00', completedBy: 'person_1' },
      });
      await runAsPackage(container.authority, 'tasks', () => container.bus.emit(completed.name, completed));
      expect({ focusRemoved: seen.focusRemoved, deletedSeen: seen.deletedSeen }).toEqual({ focusRemoved: 1, deletedSeen: 1 });

      // Falha: o flow esgotou os retries; o evento de falha é auditado.
      const failed = buildExecutionFailedEvent({
        flowId: 'flow-focus', executionId: 'exec-1', error: 'timeout',
        correlationId: 'corr_exec-1',
      });
      expect(failed.idempotencyKey).toBe('flows:flow-focus:failed:exec-1');
      expect(validateCanonicalEvent(failed).ok).toBe(true);
      await runAsPackage(container.authority, 'flows', () => container.bus.emit(failed.name, failed));
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        name: 'flows:execution.failed',
        data: { flowId: 'flow-focus', executionId: 'exec-1', error: 'timeout' },
      });
      expect(recorder.count).toBe(0);
    } finally { ws.cleanup(); }
  });

  it('sem aprovação, a cadeia inteira é negada — nenhum pacote recebe nada', async () => {
    const recorder = makePrompt();
    recorder.setMode('deny');
    const { ws, container } = setup(recorder.prompt);
    try {
      const seen = { calendar: 0, flows: 0 };
      subscribe(container, 'calendar', 'tasks:task.created', () => { seen.calendar++; });
      subscribe(container, 'flows', 'tasks:task.created', () => { seen.flows++; });
      const created = buildCanonicalEvent({
        name: 'tasks:task.created', entityId: TASK.taskId,
        data: { ...TASK, title: 's3cr3t-value' },
      });
      await runAsPackage(container.authority, 'tasks', () => container.bus.emit(created.name, created));
      expect(seen).toEqual({ calendar: 0, flows: 0 });
      expect(recorder.count).toBe(2);
      expect(auditText(ws)).not.toContain('s3cr3t-value');
    } finally { ws.cleanup(); }
  });

  it('o catálogo do perfil é o único: os 8 eventos declarados pelos pacotes, sem lista fixa no kernel', () => {
    expect(getEventCatalog().entries().map(entry => entry.name)).toEqual([
      'tasks:task.created', 'tasks:task.updated', 'tasks:task.completed', 'tasks:task.deleted',
      'calendar:event.created', 'calendar:event.updated', 'calendar:event.deleted',
      'flows:execution.failed',
    ]);
    // O adaptador do Flows (Fase 3) resolve a entrada pelo nome no catálogo.
    expect(catalogEntryFor('flows:execution.failed')).toMatchObject({ package: 'flows', entity: 'execution', action: 'failed' });
    expect(catalogEntryFor('tasks:task.archived')).toBeNull();
    // O fingerprint do Calendar diferencia updates de reentregas na chave.
    expect(fingerprint({ title: 'A' })).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('regressão do CI do PR #84: governança desligada', () => {
  it('com governança desligada (perfil dev), a autoridade estrita a montante nega com AUTHORITY_DENIED', async () => {
    const ws = makeWorkspace('logos-event-acceptance-disabled-');
    const proxy = 'target::response:forward';
    const event = 'downstream::response:read';
    try {
      ws.pkg('source', { 'package.json': JSON.stringify({
        name: 'source',
        $: [proxy],
        runtime: { contractVersion: 1, mode: 'strict' },
      }) });
      // Perfil dev desliga a governança (Fase 2); sem ele, o Container
      // thinkiac liga a governança e o erro vira EVENT_REQUEST_DENIED —
      // foi exatamente a falha do CI do PR #84.
      const container = new Container({ workspace: ws.root, profile: 'dev' });
      expect(container.eventGovernance.enabled).toBe(false);
      const isText = (value: unknown): value is string => typeof value === 'string';
      const contract = { input: isText, output: isText };
      const downstream = () => { throw new Error('Unauthorized provider entry'); };
      container.bus.provide(event, contract, downstream, { owner: 'downstream' });
      container.bus.provide(proxy, contract, async value => await container.bus.request(event, value) as string,
        { owner: 'target' });
      await expect(runAsPackage(container.authority, 'source', () => container.bus.request(proxy, 'check')))
        .rejects.toMatchObject({ code: 'AUTHORITY_DENIED', decision: { caller: 'source', resource: event } });
    } finally { ws.cleanup(); }
  });

  it('sem perfil, o Container thinkiac liga a governança (não é o modo desligado)', () => {
    const ws = makeWorkspace('logos-event-acceptance-thinkiac-');
    try {
      ws.pkg('source', { 'package.json': JSON.stringify({ name: 'source', version: '1.0.0' }) });
      const container = new Container({ workspace: ws.root });
      expect(container.eventGovernance.enabled).toBe(true);
      expect(container.eventGovernance.profile).toBe('thinkiac');
    } finally { ws.cleanup(); }
  });
});
