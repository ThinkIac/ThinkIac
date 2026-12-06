// tests/event-governance-phase2.test.ts — Fase 2 (#81): aprovação na
// instalação, prompt com 4 opções, recibo v3 persistente e revogável, tela
// de aprovações no Shell, governança ligada por padrão no perfil ThinkIac.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { sign } from 'node:crypto';
import { Container } from '../src/kernel/container';
import { normalizePackageContract } from '../src/kernel/package-contract';
import { runAsPackage } from '../src/kernel/authority-context';
import { resolveEventGovernanceOptions } from '../src/kernel/governance-profile';
import { makeWorkspace } from './helpers';

function setup(prompt: any, extra: Record<string, any> = {}) {
  const ws = makeWorkspace('logos-event-governance-phase2-');
  ws.pkg('source', { 'package.json': JSON.stringify({ name: 'source', version: '1.0.0' }) });
  ws.pkg('target', { 'package.json': JSON.stringify({ name: 'target', version: '1.0.0' }) });
  ws.pkg('other', { 'package.json': JSON.stringify({ name: 'other', version: '1.0.0' }) });
  const container = new Container({ workspace: ws.root, eventGovernance: { enabled: true, prompt }, ...extra });
  return { ws, container };
}

function subscribe(container: Container, owner: string, pattern: string, counter: { calls: number }) {
  runAsPackage(container.authority, owner, () => container.bus.on(pattern, () => counter.calls++, { owner }));
}

async function emit(container: Container, from: string, event: string, payload: any = {}) {
  await runAsPackage(container.authority, from, () => container.bus.emit(event, payload));
}

describe('recibo v3: aprovar sempre suprime os prompts seguintes do mesmo escopo', () => {
  it('pair: mesmo evento + origem + destino não pede de novo; outro evento ou destino pede', async () => {
    let prompts = 0;
    const seen: any[] = [];
    const { ws, container } = setup((request: any) => {
      prompts++;
      seen.push(request);
      return 'pair';
    });
    try {
      container.eventGovernance.registerExecutionIdentity('source', 'sha256:gen-1', 'm1');
      const calls = { calls: 0 };
      const otherCalls = { calls: 0 };
      subscribe(container, 'target', 'a', calls);
      subscribe(container, 'target', 'b', calls);
      subscribe(container, 'other', 'a', otherCalls);
      await emit(container, 'source', 'a');
      await emit(container, 'source', 'a');
      await emit(container, 'source', 'b');
      await emit(container, 'source', 'a');
      // 'a' sai 3 vezes (target) e 3 vezes (other); 'b' sai 1 vez. Prompts:
      // 'a'→target, 'a'→other, 'b'→target; o resto reusa o recibo pair.
      expect({ calls: calls.calls, other: otherCalls.calls, prompts }).toEqual({ calls: 4, other: 3, prompts: 3 });
      // O prompt recebe o escopo sugerido (par) e a origem verificada.
      expect(seen[0]).toMatchObject({ suggestedScope: 'pair', verified: true });
      const receipt = container.eventGovernance.list()[0];
      expect(receipt).toMatchObject({
        receiptVersion: 3, scope: 'pair', decision: 'pair', event: 'a',
        sourcePackage: 'source', targetPackage: 'target', operation: 'emit',
        executionIdentity: 'sha256:gen-1', manifestHash: 'm1',
        grantedBy: 'local-user', revokedAt: null,
      });
      expect(typeof receipt.grantedAt).toBe('string');
      expect(container.eventGovernance.verify(receipt)).toBe(true);
    } finally { ws.cleanup(); }
  });

  it('package: outro evento do mesmo par não pede de novo; outro destino pede', async () => {
    let prompts = 0;
    const { ws, container } = setup(() => { prompts++; return 'package'; });
    try {
      container.eventGovernance.registerExecutionIdentity('source', 'sha256:gen-1', 'm1');
      const calls = { calls: 0 };
      const otherCalls = { calls: 0 };
      subscribe(container, 'target', 'a', calls);
      subscribe(container, 'target', 'b', calls);
      subscribe(container, 'other', 'a', otherCalls);
      await emit(container, 'source', 'a');
      await emit(container, 'source', 'b');
      await emit(container, 'source', 'a');
      // Prompts: 'a'→target e 'a'→other (o 'package' amarra o destino);
      // 'b'→target e o segundo 'a' reusam. Other recebe 'a' duas vezes.
      expect({ calls: calls.calls, other: otherCalls.calls, prompts }).toEqual({ calls: 3, other: 2, prompts: 2 });
    } finally { ws.cleanup(); }
  });

  it('requestResponse com recibo pair também suprime o segundo prompt', async () => {
    let prompts = 0;
    const { ws, container } = setup(() => { prompts++; return 'pair'; });
    try {
      container.eventGovernance.registerExecutionIdentity('source', 'sha256:gen-1', 'm1');
      const isText = (value: unknown): value is string => typeof value === 'string';
      container.bus.provide('target::read:thing', { input: isText, output: isText }, () => 'ok', { owner: 'target' });
      const call = () => runAsPackage(container.authority, 'source', () => container.bus.request('target::read:thing', 'x'));
      await expect(call()).resolves.toBe('ok');
      await expect(call()).resolves.toBe('ok');
      expect(prompts).toBe(1);
    } finally { ws.cleanup(); }
  });
});

describe('revogação volta a bloquear', () => {
  it('revogar o recibo faz a próxima entrega pedir aprovação de novo', async () => {
    let prompts = 0;
    const { ws, container } = setup(() => { prompts++; return 'pair'; });
    try {
      container.eventGovernance.registerExecutionIdentity('source', 'sha256:gen-1', 'm1');
      const calls = { calls: 0 };
      subscribe(container, 'target', 'a', calls);
      await emit(container, 'source', 'a');
      const [record] = container.eventGovernance.listApprovals();
      expect(record).toMatchObject({
        scope: 'pair', event: 'a', sourcePackage: 'source', targetPackage: 'target',
        executionIdentity: 'sha256:gen-1', grantedBy: 'local-user', revokedAt: null, active: true,
      });
      expect(container.eventGovernance.revoke(record.receiptId, 'joao')).toBe(true);
      expect(container.eventGovernance.revoke(record.receiptId)).toBe(false);
      await emit(container, 'source', 'a');
      expect({ calls: calls.calls, prompts }).toEqual({ calls: 2, prompts: 2 });
      expect(container.eventGovernance.listApprovals()[0]).toMatchObject({ active: false });
      expect(typeof container.eventGovernance.listApprovals()[0].revokedAt).toBe('string');
    } finally { ws.cleanup(); }
  });
});

describe('origem unverified nunca recebe sempre', () => {
  it('escolha package de origem unverified vale uma vez, com rebaixamento auditado e sem payload', async () => {
    let prompts = 0;
    const { ws, container } = setup(() => { prompts++; return 'package'; });
    try {
      const calls = { calls: 0 };
      subscribe(container, 'target', 'a', calls);
      await emit(container, 'source', 'a', { secret: 's3cr3t-value' });
      await emit(container, 'source', 'a', { secret: 's3cr3t-value' });
      expect({ calls: calls.calls, prompts }).toEqual({ calls: 2, prompts: 2 });
      for (const receipt of container.eventGovernance.list()) {
        expect(receipt).toMatchObject({ receiptVersion: 3, scope: 'once', executionIdentity: 'unverified' });
      }
      const audit = fs.readFileSync(path.join(ws.root, '.logos', 'event-governance', 'audit.jsonl'), 'utf8');
      expect(audit).toContain('unverified-source');
      expect(audit).toContain('requestedScope');
      expect(audit).not.toContain('s3cr3t-value');
      // approve() direto também recusa "sempre" para origem unverified.
      const request = container.eventGovernance.createRequest({
        event: 'a', source: 'source', sourceIntegrity: 'unverified',
        target: 'target', operation: 'emit', payload: {}, flowId: null,
      });
      expect(() => container.eventGovernance.approve(request, 'package')).toThrow(/verified executable generation/);
    } finally { ws.cleanup(); }
  });
});

describe('recibo sem manifestHash nunca autoriza entrega nova', () => {
  it('approve() direto com pair/package e sem manifestHash lança, mesmo com origem verificada', async () => {
    const { ws, container } = setup(() => 'pair');
    try {
      container.eventGovernance.registerExecutionIdentity('source', 'sha256:gen-1');
      const request = container.eventGovernance.createRequest({
        event: 'a', source: 'source', sourceIntegrity: 'sha256:gen-1',
        target: 'target', operation: 'emit', payload: {}, flowId: null,
      });
      expect(request.manifestHash).toBeNull();
      expect(() => container.eventGovernance.approve(request, 'pair')).toThrow(/manifest hash/);
      expect(() => container.eventGovernance.approve(request, 'package')).toThrow(/manifest hash/);
      // once não exige manifesto: é só o registro da entrega corrente, que
      // nunca autoriza entregas novas mesmo assim.
      expect(container.eventGovernance.approve(request, 'once')).toMatchObject({ scope: 'once', manifestHash: null });
    } finally { ws.cleanup(); }
  });

  it('prompt com pair para origem verificada sem manifesto degrada para once, com auditoria', async () => {
    let prompts = 0;
    const { ws, container } = setup(() => { prompts++; return 'pair'; });
    try {
      container.eventGovernance.registerExecutionIdentity('source', 'sha256:gen-1');
      const calls = { calls: 0 };
      subscribe(container, 'target', 'a', calls);
      await emit(container, 'source', 'a');
      await emit(container, 'source', 'a');
      // O recibo once não é reutilizável: a segunda entrega pede de novo.
      expect({ calls: calls.calls, prompts }).toEqual({ calls: 2, prompts: 2 });
      for (const receipt of container.eventGovernance.list()) {
        expect(receipt).toMatchObject({ receiptVersion: 3, scope: 'once', executionIdentity: 'sha256:gen-1' });
      }
      const audit = fs.readFileSync(path.join(ws.root, '.logos', 'event-governance', 'audit.jsonl'), 'utf8');
      expect(audit).toContain('missing-manifest-hash');
      expect(audit).toContain('requestedScope');
    } finally { ws.cleanup(); }
  });

  it('recibo pair sem manifestHash carregado do disco não é reusado', async () => {
    // Canônico igual ao do kernel (event-governance.ts): sem ele a assinatura
    // do recibo adulterado não verifica e o load o descartaria por outro motivo.
    const canonical = (value: any): string => {
      if (value === undefined) return 'null';
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    };
    let prompts = 0;
    const { ws, container } = setup(() => { prompts++; return 'pair'; });
    try {
      container.eventGovernance.registerExecutionIdentity('source', 'sha256:gen-1', 'm1');
      const calls = { calls: 0 };
      subscribe(container, 'target', 'a', calls);
      await emit(container, 'source', 'a');
      expect(prompts).toBe(1);
      const dataDir = path.join(ws.root, '.logos', 'event-governance');
      // Adultera o recibo persistido: tira o manifestHash e reassina com a
      // chave do host, como faria um recibo criado antes desta exigência.
      const [receipt] = container.eventGovernance.list();
      const { signature: _signature, revokedAt: _revokedAt, ...body } = receipt as any;
      const tampered = { ...body, manifestHash: null };
      tampered.signature = sign(null, Buffer.from(canonical(tampered)), fs.readFileSync(path.join(dataDir, 'signing-key.pem'), 'utf8')).toString('base64url');
      fs.writeFileSync(path.join(dataDir, 'receipts.json'), JSON.stringify([{ ...tampered, revokedAt: null }], null, 2), { mode: 0o600 });
      // Nova instância sobre o mesmo diretório: o recibo sem hash carrega
      // (assinatura válida), mas não autoriza a entrega nova.
      const container2 = new Container({ workspace: ws.root, eventGovernance: { enabled: true, prompt: () => { prompts++; return 'pair'; } } });
      container2.eventGovernance.registerExecutionIdentity('source', 'sha256:gen-1', 'm1');
      expect(container2.eventGovernance.list()).toHaveLength(1);
      expect(container2.eventGovernance.list()[0]).toMatchObject({ scope: 'pair', manifestHash: null });
      const request = container2.eventGovernance.createRequest({
        event: 'a', source: 'source', sourceIntegrity: 'sha256:gen-1',
        target: 'target', operation: 'emit', payload: {}, flowId: null,
      });
      expect(await container2.eventGovernance.authorize(request)).toBe(true);
      expect(prompts).toBe(2);
    } finally { ws.cleanup(); }
  });
});

describe('aprovação na instalação, em bloco', () => {
  it('manifesto aprovado não pede prompt; evento novo pede; mudança de manifesto invalida', async () => {
    let prompts = 0;
    const { ws, container } = setup(() => { prompts++; return 'pair'; });
    try {
      container.eventGovernance.registerExecutionIdentity('target', 'sha256:gen-target', 'mt');
      const first = container.eventGovernance.approveInstall(
        { package: 'source', emits: ['tasks:task.created'], subscribes: [], tools: ['calendar.create'] },
        { grantedBy: 'joao', executionIdentity: 'sha256:gen-1' },
      );
      expect(container.eventGovernance.isManifestApproved('source', first.manifestHash)).toBe(true);
      expect(container.eventGovernance.listManifestApprovals()).toHaveLength(1);
      const calls = { calls: 0 };
      subscribe(container, 'target', 'tasks:task.created', calls);
      subscribe(container, 'target', 'tasks:task.updated', calls);
      await emit(container, 'source', 'tasks:task.created');
      await emit(container, 'source', 'tasks:task.created');
      expect({ calls: calls.calls, prompts }).toEqual({ calls: 2, prompts: 0 });
      await emit(container, 'source', 'tasks:task.updated');
      await emit(container, 'source', 'tasks:task.updated');
      expect({ calls: calls.calls, prompts }).toEqual({ calls: 4, prompts: 1 });
      // Manifesto novo: a aprovação antiga cai e o evento antigo volta a pedir.
      container.eventGovernance.approveInstall(
        { package: 'source', emits: ['tasks:task.completed'], subscribes: [], tools: [] },
        { grantedBy: 'joao', executionIdentity: 'sha256:gen-2' },
      );
      expect(container.eventGovernance.isManifestApproved('source', first.manifestHash)).toBe(false);
      expect(container.eventGovernance.listManifestApprovals()[0].revokedAt).not.toBeNull();
      await emit(container, 'source', 'tasks:task.created');
      expect(prompts).toBe(2);
    } finally { ws.cleanup(); }
  });
});

describe('perfil e exceções', () => {
  it('eventos logos:* do kernel nunca pedem prompt', async () => {
    let prompts = 0;
    const { ws, container } = setup(() => { prompts++; return 'deny'; });
    try {
      const calls = { calls: 0 };
      subscribe(container, 'target', 'logos:ready', calls);
      await emit(container, 'source', 'logos:ready');
      expect({ calls: calls.calls, prompts }).toEqual({ calls: 1, prompts: 0 });
    } finally { ws.cleanup(); }
  });

  it('perfil thinkiac liga por padrão e ignora enabled:false; dev/test desligam; perfil desconhecido erra', () => {
    expect(resolveEventGovernanceOptions({ profile: 'dev', eventGovernance: { enabled: true } }))
      .toMatchObject({ enabled: false, profile: 'dev' });
    expect(resolveEventGovernanceOptions({ profile: 'test' }))
      .toMatchObject({ enabled: false, profile: 'test' });
    expect(resolveEventGovernanceOptions({ profile: 'thinkiac', eventGovernance: { enabled: false } }))
      .toMatchObject({ enabled: true, profile: 'thinkiac', governanceForcedOn: true });
    expect(resolveEventGovernanceOptions({})).toMatchObject({ enabled: true, profile: 'thinkiac' });
    expect(() => resolveEventGovernanceOptions({ profile: 'prod' })).toThrow(/perfil de governança desconhecido/);
  });

  it('Container com perfil dev desliga; sem perfil, thinkiac liga', () => {
    const ws = makeWorkspace('logos-event-governance-profile-');
    try {
      ws.pkg('source', { 'package.json': JSON.stringify({ name: 'source', version: '1.0.0' }) });
      const dev = new Container({ workspace: ws.root, profile: 'dev', eventGovernance: { enabled: true } });
      expect(dev.eventGovernance.enabled).toBe(false);
      expect(dev.eventGovernance.profile).toBe('dev');
      const thinkiac = new Container({ workspace: ws.root, profile: 'thinkiac', eventGovernance: { enabled: false } });
      expect(thinkiac.eventGovernance.enabled).toBe(true);
      expect(thinkiac.eventGovernance.forcedOn).toBe(true);
    } finally { ws.cleanup(); }
  });
});

describe('autoridade estrita veta com governança ligada (enforce rastreável)', () => {
  it('negação do manifesto bloqueia a entrega antes do prompt e fica registrada no relatório', async () => {
    const ws = makeWorkspace('logos-event-governance-enforce-');
    let prompts = 0;
    try {
      // `$` alcança agent::llm:call, mas o manifesto strict não declara
      // permissions.events.publish para ele: o piso `$` passa, o manifesto veta.
      const manifest = {
        name: 'agenda', version: '1.0.0', $: ['agent::llm:call'],
        runtime: { contractVersion: 1, mode: 'strict' },
      };
      ws.pkg('agenda', { 'package.json': JSON.stringify(manifest) });
      const container = new Container({
        workspace: ws.root,
        eventGovernance: { enabled: true, prompt: () => { prompts++; return 'pair'; } },
      });
      container.registry.setActiveContract('agenda', normalizePackageContract(manifest));
      const calls = { calls: 0 };
      container.bus.on('agent::llm:call', () => calls.calls++, { owner: 'system' });

      await expect(runAsPackage(container.authority, 'agenda', () =>
        container.bus.emit('agent::llm:call', {}))).rejects.toMatchObject({
        code: 'AUTHORITY_DENIED',
        decision: {
          caller: 'agenda', surface: 'events', operation: 'publish',
          resource: 'agent::llm:call', allowed: false, declared: false,
        },
      });
      // O veto acontece antes de qualquer prompt da governança e nada é entregue.
      expect({ calls: calls.calls, prompts }).toEqual({ calls: 0, prompts: 0 });
      // ...e a decisão negada está no relatório de autoridade, sem payload.
      expect(container.authority.report('agenda').operations).toContainEqual(expect.objectContaining({
        surface: 'events', operation: 'publish', resource: 'agent::llm:call', allowed: false, declared: false,
      }));
      expect(container.authority.report('agenda').violations).toContainEqual(expect.objectContaining({
        surface: 'events', operation: 'publish', resource: 'agent::llm:call', allowed: false,
      }));
    } finally { ws.cleanup(); }
  });
});
