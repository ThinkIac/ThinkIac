export { resolvedParameterDocs } from './metadata-contracts';
import { modelCatalog, packageRoot } from './model-catalog';
import { modelBinding } from './model-bindings';
import fs from 'fs';
import path from 'path';
import Module from 'module';

let compiler: any;
let compilerSpec: string | undefined;

/**
 * Revisão explícita do LogosType fixada enquanto não há versão publicada no
 * npm (Fase 0, ThinkIac/ThinkIac#81). A linguagem JÁ está na main do
 * ThinkIac/LogosType e o pacote declara a versão 2.7.1 — mas o nome
 * `logostype` não existe no registry (404), então não há versão semântica
 * para referenciar. `vendor/packages/logos/package.json` e
 * `profiles/default.json` fixam esta mesma revisão; o lockfile da raiz
 * registra o `resolved` e o `integrity` correspondentes. Para subir de
 * revisão, regenere o lockfile (`npm install`) — não edite só o `resolved`.
 * Quando `logostype` for publicado, troque o pin por versão semântica aqui,
 * nos dois `package.json` e no lockfile, e apague esta constante.
 */
export const LOGOSTYPE_PINNED_REVISION = '6de04772b43ae85c8bf13bbcaff95f2c3c1555a6';
export const LOGOSTYPE_PACKAGE = 'logostype';

/** Como o compilador é localizado: override explícito ou o pacote padrão. */
export function typeCompilerSpec(): string {
  return process.env.LOGOS_TYPE_COMPILER || LOGOSTYPE_PACKAGE;
}

/**
 * Resolve o compilador LogosType incluído por padrão no bootstrap().
 * Chamado no início do boot para falhar rápido com uma mensagem acionável
 * quando a instalação está incompleta, em vez de falhar só no primeiro
 * arquivo .type escaneado. Não memoiza falhas: trocar LOGOS_TYPE_COMPILER
 * ou instalar o pacote permite nova tentativa no mesmo processo.
 */
export function resolveTypeCompiler(): any {
  const spec = typeCompilerSpec();
  if (compiler !== undefined && compilerSpec === spec) return compiler;
  try {
    compiler = require(spec);
  } catch (error: any) {
    compiler = undefined;
    compilerSpec = undefined;
    throw new Error(
      `[logos] LogosType compiler unavailable: cannot require "${spec}"` +
      (process.env.LOGOS_TYPE_COMPILER ? ' (from LOGOS_TYPE_COMPILER)' : '') +
      `. .type contracts compile by default; install the pinned logostype revision ` +
      `${LOGOSTYPE_PINNED_REVISION} (github:ThinkIac/LogosType) or set LOGOS_TYPE_COMPILER ` +
      `to a working compiler. Original error: ${error?.message ?? error}`,
      { cause: error },
    );
  }
  compilerSpec = spec;
  return compiler;
}

/** Diagnóstico do compilador padrão, sem lançar quando ele está ausente. */
export function getTypeCompilerInfo(): { spec: string; revision: string; version: string | null; available: boolean } {
  const spec = typeCompilerSpec();
  let available = false;
  let version: string | null = null;
  try {
    resolveTypeCompiler();
    available = true;
    try { version = require(`${spec}/package.json`).version ?? null; } catch { /* sem versão legível */ }
  } catch { available = false; }
  return { spec, revision: LOGOSTYPE_PINNED_REVISION, version, available };
}

/** Source formats compiled by the embedded LogosType/CoffeeScript compiler. */
export function isTypeSource(filename: string): boolean {
  return /\.(?:type|coffee|coffe)$/i.test(filename);
}

/** The language compiler owns syntax, documentation and automatic exports. */
export function compileType(source: string, filename: string): { js: string; docs: Record<string, string> } {
  const language = resolveTypeCompiler();
  const root = packageRoot(filename);
  const catalog = /\.type$/i.test(filename) && fs.existsSync(path.join(root, 'package.json')) && modelCatalog(root);
  const primaryKeyModels = catalog
    ? Object.entries(catalog.models).filter(([, model]) => model.primaryKey).map(([name, model]) => ({
      name,
      primaryKey: model.primaryKey,
      fields: model.fields,
    }))
    : [];
  return language.compileResource(source, { filename, primaryKeyModels });
}

/** A local loader: no process-wide require.extensions hook or generated files. */
export function loadType(filename: string, js?: string, validate?: (filename: string) => void, binding = modelBinding): any {
  filename = fs.realpathSync(filename);
  validate?.(filename);
  if (require.cache[filename]) return require.cache[filename]!.exports;
  const compiled = js ?? compileType(fs.readFileSync(filename, 'utf8'), filename).js;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = (Module as any)._nodeModulePaths(path.dirname(filename));
  const nativeRequire = loaded.require.bind(loaded);
  loaded.require = (id: string) => {
    if (id.startsWith('.') || path.isAbsolute(id)) {
      const target = path.resolve(path.dirname(filename), id);
      if (isTypeSource(target)) return loadType(target, undefined, validate, binding);
    }
    return nativeRequire(id);
  };
  require.cache[filename] = loaded;
  try {
    const root = packageRoot(filename);
    const names = Object.keys(modelCatalog(root).models).filter(name => !['module', 'exports', 'require', '__filename', '__dirname', 'arguments', 'eval'].includes(name));
    // Parameters supply ambient names without globals or textual identifier replacement.
    // CoffeeScript locals and function parameters keep their normal lexical precedence.
    (loaded as any).__logosModels = names.map(name => binding(root, name));
    const close = '\n}).apply(this, module.__logosModels);\n';
    const mappedBody = /^(\/\/# sourceMappingURL=.*)$/m.test(compiled)
      ? compiled.replace(/^(\/\/# sourceMappingURL=.*)$/m, close + '$1') : compiled + close;
    const body = names.length ? `(function(${names.join(',')}){` + mappedBody : compiled;
    (loaded as any)._compile(body, filename);
    delete (loaded as any).__logosModels;
    loaded.loaded = true;
    return loaded.exports;
  } catch (error) {
    delete require.cache[filename];
    throw error;
  }
}
