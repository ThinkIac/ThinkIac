// kernel/authority-expansions.ts — expansões de autoridade pendentes, sem
// guardar estado novo.
//
// O estabilizador barra um `runtime_commit` quando o manifesto em disco
// alarga a autoridade do pacote face ao contrato ativo (check
// `authority:expansion` em staging, no módulo stabilizer externo): a
// aprovação correspondente só existe em memória no `AccessController` e só
// pode ser registada por código dentro do processo do host. Não havia
// nenhuma forma de *descobrir* que uma expansão está pendente nem de a
// aprovar por tool/rota.
//
// Este módulo resolve a descoberta sem guardar estado nenhum: a expansão
// pendente é *recalculada* a pedido a partir do que já existe — contrato
// ativo no registry vs. manifesto em disco normalizado, com as mesmas
// funções que o staging usa (`normalizePackageContract`,
// `diffPackageAuthority`). Isso torna a descoberta exata e à prova de
// restart: se o manifesto mudou desde a falha do staging, os hashes mudam
// com ele e uma aprovação antiga deixa de servir (fail-closed); se o
// commit passou, a expansão desaparece da lista porque o contrato ativo já
// é o novo. A aprovação em si continua em memória e de uso único, como
// antes — ver `AccessController.approveExpansion`.
//
// A superfície MCP (`runtime_pending_expansions`,
// `runtime_approve_expansion`) vive no módulo externo de tools
// (ThinkIac/tools) e consome estas funções; o contrato das tools está em
// `modules/contracts/tools.ts`. Ver `docs/authority-expansions.md`.

import { randomUUID } from 'node:crypto';
import type { AuthorityExpansionApproval } from './access-controller';
import type { Container } from './container';
import {
  diffPackageAuthority,
  normalizePackageContract,
  type PackageContractV1,
} from './package-contract';

/** Uma expansão por aprovar, com tudo o que o flutuante precisa de mostrar. */
export interface PendingAuthorityExpansion {
  /** Pasta do pacote (ex. `minimous`). */
  package: string;
  /** Hash do contrato ativo (o `beforeHash` da aprovação). */
  beforeHash: string;
  /** Hash do contrato candidato em disco (o `afterHash` da aprovação). */
  afterHash: string;
  /** Entradas de autoridade novas, exatas e ordenadas (ex. `provides.events:minimous:*`). */
  expanded: string[];
  /** Já existe uma aprovação registada (e ainda não consumida) para este triplo exato. */
  approved: boolean;
  /** `decisionId` da aprovação existente, quando `approved` é true. */
  approvedDecisionId?: string;
}

export interface ApproveExpansionOptions {
  /** Identificador livre da decisão (auditoria; gerado quando omitido). */
  decisionId?: string;
  /** Hashes/lista exibidos ao aprovar: têm de bater com o recálculo, senão a aprovação é recusada. */
  beforeHash?: string;
  afterHash?: string;
  expanded?: string[];
}

/**
 * Recalcula a expansão pendente de um pacote: o mesmo diff que o staging
 * faz, sem correr o staging. Devolve null quando não há nada por aprovar —
 * sem contrato ativo, com o manifesto candidato inválido (o staging falha
 * em `contract:valid` antes do check de autoridade), ou sem crescimento de
 * autoridade. Uma redução de autoridade nunca é uma expansão.
 */
export function computePendingExpansion(container: Container, pkgFolder: string): PendingAuthorityExpansion | null {
  const active = container.registry.getActiveContract(pkgFolder);
  if (!active) return null;
  let candidate;
  try {
    candidate = normalizePackageContract(container.registry.getPackage(pkgFolder));
  } catch {
    return null;
  }
  const diff = diffPackageAuthority(active.contract as PackageContractV1, candidate.contract as PackageContractV1);
  if (!diff.expanded.length) return null;
  const approval = container.authority.peekExpansionApproval({
    package: pkgFolder,
    beforeHash: active.hash,
    afterHash: candidate.hash,
    expanded: diff.expanded,
  });
  return {
    package: pkgFolder,
    beforeHash: active.hash,
    afterHash: candidate.hash,
    expanded: diff.expanded,
    approved: approval !== null,
    ...(approval ? { approvedDecisionId: approval.decisionId } : {}),
  };
}

/** Todas as expansões pendentes, ordenadas por pacote. */
export function listPendingExpansions(container: Container): PendingAuthorityExpansion[] {
  const pending: PendingAuthorityExpansion[] = [];
  for (const folder of container.registry.activeContractFolders()) {
    const expansion = computePendingExpansion(container, folder);
    if (expansion) pending.push(expansion);
  }
  return pending;
}

/**
 * Regista a aprovação hash-bound da expansão pendente de um pacote, pronta
 * para o próximo `runtime_commit` a consumir. Recalcula sempre no momento
 * da aprovação: se os hashes/lista passados em `options` não baterem com o
 * recálculo (o manifesto mudou desde a descoberta), recusa em vez de
 * aprovar outro manifesto. Cada chamada regista uma decisão nova; a
 * aprovação é de uso único e só vive em memória — um restart entre a
 * aprovação e o commit invalida-a e é preciso aprovar de novo.
 */
export function approvePendingExpansion(
  container: Container,
  pkgFolder: string,
  options: ApproveExpansionOptions = {},
): AuthorityExpansionApproval {
  const pending = computePendingExpansion(container, pkgFolder);
  if (!pending) {
    throw new Error(
      `no pending authority expansion for "${pkgFolder}": no active contract, invalid candidate manifest, or no authority growth`,
    );
  }
  if (options.beforeHash !== undefined && options.beforeHash !== pending.beforeHash) {
    throw new Error(
      `authority expansion approval for "${pkgFolder}" is stale: beforeHash changed since discovery (expected ${pending.beforeHash}, got ${options.beforeHash}) — list the pending expansions again`,
    );
  }
  if (options.afterHash !== undefined && options.afterHash !== pending.afterHash) {
    throw new Error(
      `authority expansion approval for "${pkgFolder}" is stale: afterHash changed since discovery (expected ${pending.afterHash}, got ${options.afterHash}) — list the pending expansions again`,
    );
  }
  if (options.expanded !== undefined) {
    const expected = [...new Set(options.expanded)].sort();
    if (expected.length !== pending.expanded.length || expected.some((item, index) => item !== pending.expanded[index])) {
      throw new Error(
        `authority expansion approval for "${pkgFolder}" is stale: expanded list changed since discovery — list the pending expansions again`,
      );
    }
  }
  const approval: AuthorityExpansionApproval = {
    decisionId: options.decisionId || randomUUID(),
    package: pkgFolder,
    beforeHash: pending.beforeHash,
    afterHash: pending.afterHash,
    expanded: pending.expanded,
  };
  container.authority.approveExpansion(approval);
  return approval;
}
