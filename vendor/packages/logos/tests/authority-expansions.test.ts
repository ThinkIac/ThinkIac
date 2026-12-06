import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Container } from '../src/kernel/container';
import { normalizePackageContract } from '../src/kernel/package-contract';
import {
  approvePendingExpansion,
  computePendingExpansion,
  listPendingExpansions,
} from '../src/kernel/authority-expansions';
import { makeWorkspace } from './helpers';

function pkg(name: string, events: string[] = [], invoke: string[] = []) {
  return {
    name,
    version: '1.0.0',
    runtime: {
      contractVersion: 1,
      mode: 'strict',
      provides: { services: {}, tools: [], events },
      requires: { services: {} },
      permissions: {
        tools: { invoke, exposeToAgents: [], administer: [] },
        events: { publish: [], subscribe: [], transform: [], veto: [], request: [] },
        data: { database: [], files: [], secrets: [] },
        network: [], process: { spawn: [] }, ui: [],
      },
    },
  };
}

describe('pending authority expansions', () => {
  it('returns null without an active contract', () => {
    const ws = makeWorkspace('logos-authority-expansions-');
    try {
      ws.pkg('pilot', { 'package.json': JSON.stringify(pkg('pilot', ['minimous:ping'])) });
      const container = new Container({ workspace: ws.root });
      expect(computePendingExpansion(container, 'pilot')).toBeNull();
      expect(listPendingExpansions(container)).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  it('detects an added provided event as a pending expansion', () => {
    const ws = makeWorkspace('logos-authority-expansions-');
    try {
      const beforeManifest = pkg('pilot');
      ws.pkg('pilot', { 'package.json': JSON.stringify(beforeManifest) });
      const container = new Container({ workspace: ws.root });
      container.registry.setActiveContract('pilot', normalizePackageContract(beforeManifest));

      const afterManifest = pkg('pilot', ['minimous:ping']);
      fs.writeFileSync(path.join(ws.root, 'pilot', 'package.json'), JSON.stringify(afterManifest));

      const pending = computePendingExpansion(container, 'pilot');
      expect(pending).not.toBeNull();
      expect(pending?.package).toBe('pilot');
      expect(pending?.beforeHash).toBe(normalizePackageContract(beforeManifest).hash);
      expect(pending?.afterHash).toBe(normalizePackageContract(afterManifest).hash);
      expect(pending?.expanded).toEqual(['provides.events:minimous:ping']);
      expect(pending?.approved).toBe(false);
      expect(listPendingExpansions(container)).toEqual([pending]);
    } finally {
      ws.cleanup();
    }
  });

  it('returns null when authority only shrinks', () => {
    const ws = makeWorkspace('logos-authority-expansions-');
    try {
      const beforeManifest = pkg('pilot', [], ['target.old']);
      ws.pkg('pilot', { 'package.json': JSON.stringify(beforeManifest) });
      const container = new Container({ workspace: ws.root });
      container.registry.setActiveContract('pilot', normalizePackageContract(beforeManifest));

      const afterManifest = pkg('pilot');
      fs.writeFileSync(path.join(ws.root, 'pilot', 'package.json'), JSON.stringify(afterManifest));

      expect(computePendingExpansion(container, 'pilot')).toBeNull();
      expect(listPendingExpansions(container)).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  it('treats an added $ event call as an expansion', () => {
    const ws = makeWorkspace('logos-authority-expansions-');
    try {
      const beforeManifest = { name: 'pilot', version: '1.0.0', $: ['agent::llm:call'] };
      ws.pkg('pilot', { 'package.json': JSON.stringify(beforeManifest) });
      const container = new Container({ workspace: ws.root });
      container.registry.setActiveContract('pilot', normalizePackageContract(beforeManifest));

      const afterManifest = { ...beforeManifest, $: ['agent::llm:call', 'ntfy::notification:send'] };
      fs.writeFileSync(path.join(ws.root, 'pilot', 'package.json'), JSON.stringify(afterManifest));

      expect(computePendingExpansion(container, 'pilot')?.expanded).toEqual(['eventCalls:ntfy::notification:send']);
    } finally {
      ws.cleanup();
    }
  });

  it('approve records a hash-bound approval the staging check can consume', () => {
    const ws = makeWorkspace('logos-authority-expansions-');
    try {
      const beforeManifest = pkg('pilot');
      ws.pkg('pilot', { 'package.json': JSON.stringify(beforeManifest) });
      const container = new Container({ workspace: ws.root });
      container.registry.setActiveContract('pilot', normalizePackageContract(beforeManifest));

      const afterManifest = pkg('pilot', ['minimous:ping']);
      fs.writeFileSync(path.join(ws.root, 'pilot', 'package.json'), JSON.stringify(afterManifest));

      const approval = approvePendingExpansion(container, 'pilot', { decisionId: 'decision-1' });
      expect(approval.decisionId).toBe('decision-1');
      expect(approval.package).toBe('pilot');
      expect(approval.beforeHash).toBe(normalizePackageContract(beforeManifest).hash);
      expect(approval.afterHash).toBe(normalizePackageContract(afterManifest).hash);
      expect(approval.expanded).toEqual(['provides.events:minimous:ping']);

      const pending = computePendingExpansion(container, 'pilot');
      expect(pending?.approved).toBe(true);
      expect(pending?.approvedDecisionId).toBe('decision-1');

      const consumed = container.authority.consumeExpansionApproval({
        package: 'pilot',
        beforeHash: approval.beforeHash,
        afterHash: approval.afterHash,
        expanded: approval.expanded,
      });
      expect(consumed?.decisionId).toBe('decision-1');
      // Single-use: a second consume finds nothing, and the pending
      // expansion is unapproved again.
      expect(container.authority.consumeExpansionApproval({
        package: 'pilot',
        beforeHash: approval.beforeHash,
        afterHash: approval.afterHash,
        expanded: approval.expanded,
      })).toBeNull();
      expect(computePendingExpansion(container, 'pilot')?.approved).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  it('approve throws when nothing is pending', () => {
    const ws = makeWorkspace('logos-authority-expansions-');
    try {
      const beforeManifest = pkg('pilot');
      ws.pkg('pilot', { 'package.json': JSON.stringify(beforeManifest) });
      const container = new Container({ workspace: ws.root });
      container.registry.setActiveContract('pilot', normalizePackageContract(beforeManifest));
      expect(() => approvePendingExpansion(container, 'pilot')).toThrow(/no pending authority expansion/);
    } finally {
      ws.cleanup();
    }
  });

  it('approve refuses stale hashes and re-approves the current manifest', () => {
    const ws = makeWorkspace('logos-authority-expansions-');
    try {
      const beforeManifest = pkg('pilot');
      ws.pkg('pilot', { 'package.json': JSON.stringify(beforeManifest) });
      const container = new Container({ workspace: ws.root });
      container.registry.setActiveContract('pilot', normalizePackageContract(beforeManifest));

      const firstManifest = pkg('pilot', ['minimous:ping']);
      fs.writeFileSync(path.join(ws.root, 'pilot', 'package.json'), JSON.stringify(firstManifest));
      const staleAfterHash = normalizePackageContract(firstManifest).hash;

      const secondManifest = pkg('pilot', ['minimous:ping', 'minimous:pong']);
      fs.writeFileSync(path.join(ws.root, 'pilot', 'package.json'), JSON.stringify(secondManifest));

      expect(() => approvePendingExpansion(container, 'pilot', { afterHash: staleAfterHash })).toThrow(/stale/);
      const approval = approvePendingExpansion(container, 'pilot');
      expect(approval.afterHash).toBe(normalizePackageContract(secondManifest).hash);
      expect(approval.expanded).toEqual(['provides.events:minimous:ping', 'provides.events:minimous:pong']);
    } finally {
      ws.cleanup();
    }
  });

  it('listPendingExpansions finds only the package with growth', () => {
    const ws = makeWorkspace('logos-authority-expansions-');
    try {
      const pilotBefore = pkg('pilot');
      const quietBefore = pkg('quiet');
      ws.pkg('pilot', { 'package.json': JSON.stringify(pilotBefore) });
      ws.pkg('quiet', { 'package.json': JSON.stringify(quietBefore) });
      const container = new Container({ workspace: ws.root });
      container.registry.setActiveContract('pilot', normalizePackageContract(pilotBefore));
      container.registry.setActiveContract('quiet', normalizePackageContract(quietBefore));

      fs.writeFileSync(path.join(ws.root, 'pilot', 'package.json'), JSON.stringify(pkg('pilot', ['minimous:ping'])));

      const pending = listPendingExpansions(container);
      expect(pending.map(item => item.package)).toEqual(['pilot']);
    } finally {
      ws.cleanup();
    }
  });
});
