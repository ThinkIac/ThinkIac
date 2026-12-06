// tests/logostype-default.test.ts — Fase 0 (ThinkIac/ThinkIac#81): LogosType
// por padrão, sem quebrar JS.
//
// Um pacote novo, criado só com package.json + um contrato .type, compila,
// valida no boot e aparece no catálogo — sem nenhuma configuração manual de
// linguagem (sem externalModules, sem LOGOS_TYPE_COMPILER, sem flag no
// perfil). Um pacote .js vizinho continua funcionando lado a lado.
//
// O fail-fast é condicional (#82): o boot só falha quando o compilador faz
// falta de verdade — workspace com fontes `.type` ou perfil que exige o
// compilador (`logosType.required`). Num workspace só-JS sem `.type`, o boot
// continua com aviso visível em vez de falhar.
//
// A ordem importa: o teste de falha rápida roda primeiro, antes que o
// compilador seja memorizado com a especificação boa.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrap } from '../src/index';
import { getTypeCompilerInfo, LOGOSTYPE_PINNED_REVISION, resolveTypeCompiler, typeCompilerRequired, workspaceHasTypeSources } from '../src/kernel/type-source';
import { scanCache } from '../src/kernel/scan';
import { makeWorkspace, FixtureWorkspace } from './helpers';

let ws: FixtureWorkspace;
const running: any[] = [];

beforeEach(() => { ws = makeWorkspace(); scanCache.clear(); });
afterEach(async () => {
  for (const instance of running.splice(0)) await instance.close();
  ws.cleanup();
  delete process.env.LOGOS_TYPE_COMPILER;
});

const port = () => 35000 + Math.floor(Math.random() * 2000);
const block = (registration: string) => `###\n# @register ${registration}\n#\n###\n`;

describe('LogosType por padrão (Fase 0)', () => {
  it('falha rápido com mensagem acionável quando o compilador não existe e há .type no workspace', async () => {
    // O .type existe (o conteúdo nem chega a ser compilado: o boot falha antes).
    ws.pkg('precisa', { 'package.json': '{"name":"precisa"}', 'a.type': 'exports.a = 1\n' });
    expect(workspaceHasTypeSources(ws.root)).toBe(true);
    expect(typeCompilerRequired(ws.root, false)).toBe(true);
    process.env.LOGOS_TYPE_COMPILER = 'logos-type-compiler-inexistente';
    await expect(bootstrap({ workspace: ws.root })).rejects.toThrow(/LogosType compiler/i);
    await expect(bootstrap({ workspace: ws.root })).rejects.toThrow(/6de0477/);
    expect(getTypeCompilerInfo().available).toBe(false);
  });

  it('workspaceHasTypeSources encontra .type em qualquer profundidade e ignora node_modules', () => {
    expect(workspaceHasTypeSources(ws.root)).toBe(false);
    expect(workspaceHasTypeSources(ws.root + '/nao-existe')).toBe(false);
    const ws2 = makeWorkspace();
    try {
      ws2.pkg('node_modules/fake', { 'package.json': '{"name":"fake"}', 'x.type': 'exports.x = 1\n' });
      expect(workspaceHasTypeSources(ws2.root)).toBe(false);
    } finally {
      ws2.cleanup();
    }
    ws.pkg('a/b', { 'package.json': '{"name":"a"}', 'deep.type': 'exports.x = 1\n' });
    expect(workspaceHasTypeSources(ws.root)).toBe(true);
    expect(typeCompilerRequired(ws.root, false)).toBe(true);
    expect(typeCompilerRequired(ws.root, true)).toBe(true);
  });

  it('sem .type no workspace, o boot continua com aviso visível em vez de falhar', async () => {
    process.env.LOGOS_TYPE_COMPILER = 'logos-type-compiler-inexistente';
    expect(workspaceHasTypeSources(ws.root)).toBe(false);
    expect(typeCompilerRequired(ws.root, false)).toBe(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const runtime = await bootstrap({ workspace: ws.root, port: port(), views: { enabled: false } });
      running.push(runtime);
      if (runtime.stabilizer) await runtime.stabilizer.workspaceReady;
      expect(runtime.container.state('runtime').get('ready')).toBe(true);
      expect(getTypeCompilerInfo().available).toBe(false);
      const output = [...warn.mock.calls, ...log.mock.calls].flat().join('\n');
      expect(output).toMatch(/LogosType compiler unavailable/i);
      expect(output).toMatch(/continuing without \.type support/i);
      expect(output).toMatch(/6de0477/);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it('o perfil pode exigir o compilador mesmo sem .type no workspace', async () => {
    process.env.LOGOS_TYPE_COMPILER = 'logos-type-compiler-inexistente';
    expect(typeCompilerRequired(ws.root, true)).toBe(true);
    await expect(bootstrap({ workspace: ws.root, logosType: { required: true } })).rejects.toThrow(/LogosType compiler/i);
    await expect(bootstrap({ workspace: ws.root, logosType: { required: true } })).rejects.toThrow(/6de0477/);
    expect(getTypeCompilerInfo().available).toBe(false);
  });

  it('resolve o compilador fixado por padrão, sem configuração', () => {
    const info = getTypeCompilerInfo();
    expect(info.spec).toBe('logostype');
    expect(info.revision).toBe(LOGOSTYPE_PINNED_REVISION);
    expect(info.revision).toBe('6de04772b43ae85c8bf13bbcaff95f2c3c1555a6');
    expect(info.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(info.available).toBe(true);
    expect(typeof resolveTypeCompiler().compileResource).toBe('function');
  });

  it('o compilador resolvido sobrevive ao sumiço do override (filho isolado congela process.env)', () => {
    const first = resolveTypeCompiler();
    expect(typeof first.compileResource).toBe('function');
    const prev = process.env.LOGOS_TYPE_COMPILER;
    try {
      // Simula o filho isolado: após o boot, process.env é congelado e só
      // NODE_ENV sobrevive — o override some, mas o compilador já resolvido
      // continua válido e não é resolvido de novo.
      delete process.env.LOGOS_TYPE_COMPILER;
      expect(resolveTypeCompiler()).toBe(first);
      expect(getTypeCompilerInfo().available).toBe(true);
      // Override explícito diferente resolve de novo (mesmo módulo, via cache).
      process.env.LOGOS_TYPE_COMPILER = require.resolve('logostype');
      expect(resolveTypeCompiler()).toBe(first);
    } finally {
      if (prev === undefined) delete process.env.LOGOS_TYPE_COMPILER;
      else process.env.LOGOS_TYPE_COMPILER = prev;
    }
  });

  it('um pacote novo compila um contrato .type, valida no boot e entra no catálogo', async () => {
    // "Template" mínimo de pacote novo: só package.json + .type.
    ws.pkg('catalogo/arith', { 'package.json': '{"name":"arith"}',
      'index.type': block('type arithmetic') + 'arithmetic = (context) ->\n  contracts:\n    arithmetic: {input: ["number"], output: "number"}\n  resources:\n    arithmetic: (resource) -> context.state.set resource.declaration.name, resource.handler\n',
    });
    ws.pkg('novo', { 'package.json': '{"name":"novo"}',
      'calc.type': block('arithmetic double').replace('#\n###', '# @returns "number"\n###') + 'exports.double = (n) -> n * 2\n',
      // JS (CommonJS) continua aceito lado a lado, sem prazo de remoção.
      'legacy.js': 'exports.triple = function triple(n) { /**\n * @register arithmetic triple\n * @returns "number"\n */ return n * 3; };\n',
    });

    // Sem externalModules, sem LOGOS_TYPE_COMPILER, sem flag de linguagem.
    const runtime = await bootstrap({ workspace: ws.root, port: port(), views: { enabled: false } });
    running.push(runtime);
    if (runtime.stabilizer) await runtime.stabilizer.workspaceReady;

    // O contrato .type aparece no catálogo selado: o consumidor resolve
    // pelo provedor, e o pacote .js vizinho resolve junto.
    const state = runtime.container.state('entrypoint:workspace:catalogo/arith');
    expect(await state.get('double')(21)).toBe(42);
    expect(await state.get('triple')(14)).toBe(42);
    // O contrato foi validado no boot: ambos os pacotes ficam ativos.
    expect(runtime.container.registry.getState('catalogo/arith')?.state).toBe('active');
    expect(runtime.container.registry.getState('novo')?.state).toBe('active');
  });
});
