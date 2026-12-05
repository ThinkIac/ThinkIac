// kernel/event-governance.ts — Lógos event delivery governance (Fase 2, #81).
//
// Regra: nenhum pacote instalado recebe evento de outro pacote sem aprovação
// do dono — dada na instalação (em bloco, sobre o manifesto), na primeira
// entrega nova (prompt com 4 opções) ou nunca.
//
//   1. Na instalação, o dono aprova o manifesto de eventos do pacote (o que
//      emite, o que assina, quais tools pode chamar). Um pacote que muda o
//      manifesto volta para aprovação: a aprovação é amarrada ao hash do
//      manifesto e à identidade da execução aprovada.
//   2. Na primeira entrega nova (evento novo ou par origem→destino novo), o
//      prompt oferece exatamente 4 opções: negar / aprovar uma vez / aprovar
//      sempre para este pacote / aprovar sempre para este par origem→destino.
//      Escopo sugerido: par origem→destino.
//   3. O recibo v3 é persistente (receipts.json, 0600, assinado com Ed25519)
//      e revogável, com efeito imediato nas próximas entregas.
//
// Identidade de execução: para uma aprovação "sempre" valer para entregas
// futuras, ela precisa estar amarrada ao que realmente vai executar — não
// apenas ao manifesto, que descreve intenção. Enquanto o carregador não
// apresentar uma identidade verificável da geração em execução, a origem é
// registrada como `unverified` — e origem unverified NUNCA recebe "sempre":
// o prompt pode até oferecer as 4 opções, mas uma escolha package/pair de
// origem unverified é registrada com escopo efetivo `once` e o rebaixamento
// é auditado explicitamente (requestedScope + reason 'unverified-source'),
// nunca silencioso. O carregador/instalador apresenta identidades via
// registerExecutionIdentity(); a instalação aprova via approveInstall().
//
// Auditoria sem payload: grant, reuso de recibo, negação e revogação são
// registrados em audit.jsonl com hashes, nunca com o conteúdo do payload.

import type { EventDelegation } from './authority-context';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';

/** Escopos de aprovação do prompt (exatamente as 4 opções, menos "negar"). */
export type EventApprovalScope = 'once' | 'package' | 'pair';
export type EventApprovalChoice = EventApprovalScope | 'deny';
/** Escolha legada (pré-Fase 2): 'flow' não existe mais no prompt; é tratada como 'once'. */
export type LegacyEventApprovalChoice = EventApprovalChoice | 'flow';

export interface EventDeliveryRequest {
  deliveryId: string;
  event: string;
  source: string;
  target: string;
  sourceIntegrity: string;
  /** Identidade verificável da geração em execução; 'unverified' sem ela. */
  executionIdentity: string;
  /** Hash do manifesto de eventos da origem, quando o carregador o conhece. */
  manifestHash: string | null;
  flowId: string | null;
  payloadHash: string;
  operation: 'emit' | 'pipeline' | 'veto' | 'request' | 'extension-before' | 'extension-transform' | 'extension-after';
  occurredAt: string;
  delegation?: readonly EventDelegation[];
}

/** O que o prompt recebe: a entrega, o escopo sugerido e se a origem é verificável. */
export interface EventApprovalPromptRequest extends Readonly<EventDeliveryRequest> {
  /** Escopo sugerido no prompt: par origem→destino (mais estreito que pacote, menos repetitivo que evento). */
  suggestedScope: 'pair';
  /** false quando a origem é unverified: "sempre" não pode ser honrado. */
  verified: boolean;
}

/**
 * Recibo v3: o "sempre" persistente e revogável.
 *
 * Campos novos da Fase 2 (além dos legados, mantidos para compatibilidade de
 * leitura/assinatura): scope, sourcePackage, targetPackage, executionIdentity,
 * grantedBy, grantedAt. `decision` espelha `scope`; `issuer` espelha
 * `grantedBy`; `issuedAt` espelha `grantedAt`; `source`/`target` espelham
 * `sourcePackage`/`targetPackage`.
 */
export interface EventApprovalReceipt {
  receiptVersion: 1 | 2 | 3;
  delegationHash?: string;
  event?: string;
  target?: string;
  operation?: EventDeliveryRequest['operation'];
  receiptId: string;
  /** Escopo efetivo. Recibos legados carregados do disco podem trazer 'flow'. */
  decision: EventApprovalScope | 'flow';
  /** Escopo canônico v3 (igual a `decision` em recibos novos). */
  scope: EventApprovalScope;
  sourcePackage: string;
  targetPackage: string;
  /** Identidade verificável da execução aprovada; 'unverified' só com scope once. */
  executionIdentity: string;
  /**
   * Hash do manifesto aprovado; mudança de manifesto invalida o recibo.
   * Obrigatório para escopos reutilizáveis (`package`/`pair`): um recibo
   * reutilizável sem ele nunca autoriza entrega nova. Recibos `once` podem
   * não tê-lo — eles nunca autorizam entregas novas mesmo assim.
   */
  manifestHash?: string | null;
  grantedBy: string;
  grantedAt: string;
  revokedAt?: string | null;
  issuer: string;
  source: string;
  sourceIntegrity: string;
  flowId: string | null;
  deliveryId: string | null;
  payloadHash: string | null;
  issuedAt: string;
  keyId: string;
  signature: string;
}

export type EventDeliveryGrant = Readonly<Pick<EventDeliveryRequest, 'source' | 'target' | 'event' | 'operation'>>;

/** Manifesto de eventos de um pacote, aprovado em bloco na instalação. */
export interface EventInstallManifest {
  package: string;
  /** Eventos que o pacote emite (ex.: ["tasks:task.created"]). */
  emits: readonly string[];
  /** Eventos que o pacote assina (ex.: ["calendar:event.created"]). */
  subscribes: readonly string[];
  /** Tools que o pacote pode chamar (registradas; a execução segue a autoridade própria). */
  tools?: readonly string[];
  /** Hash do manifesto; quando omitido, é calculado do conteúdo. */
  manifestHash?: string;
}

/** Aprovação de manifesto registrada na instalação (persistente). */
export interface EventManifestApproval {
  package: string;
  manifestHash: string;
  executionIdentity: string;
  emits: readonly string[];
  subscribes: readonly string[];
  tools: readonly string[];
  grantedBy: string;
  grantedAt: string;
  revokedAt?: string | null;
}

/** Linha da tela de aprovações no Shell: o que foi aprovado, por quem, quando, em que escopo. */
export interface EventApprovalRecord {
  receiptId: string;
  scope: EventApprovalScope;
  event?: string;
  sourcePackage: string;
  targetPackage: string;
  operation?: EventDeliveryRequest['operation'];
  executionIdentity: string;
  grantedBy: string;
  grantedAt: string;
  revokedAt: string | null;
  active: boolean;
}

export interface EventGovernanceOptions {
  enabled?: boolean;
  grants?: readonly EventDeliveryGrant[];
  dataDir?: string;
  issuer?: string;
  /** Perfil ativo ('thinkiac' | 'default' | 'dev' | 'test'); ver governance-profile.ts. */
  profile?: string;
  /** Marcado por resolveEventGovernanceOptions quando o perfil impede desligar. */
  governanceForcedOn?: boolean;
  prompt?: (request: EventApprovalPromptRequest) => EventApprovalChoice | LegacyEventApprovalChoice | Promise<EventApprovalChoice | LegacyEventApprovalChoice>;
  /** Identidade que o carregador/instalador apresenta para um pacote. */
  resolveExecutionIdentity?: (packageName: string) => { executionIdentity: string; manifestHash?: string | null } | string | null;
}

function canonical(value: any): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function digest(value: any): string {
  return `sha256-${createHash('sha256').update(canonical(value)).digest('base64url')}`;
}

export function hashEventManifest(manifest: Omit<EventInstallManifest, 'manifestHash'> & { manifestHash?: string }): string {
  if (manifest.manifestHash) return manifest.manifestHash;
  return digest({ package: manifest.package, emits: [...manifest.emits].sort(), subscribes: [...manifest.subscribes].sort(), tools: [...(manifest.tools ?? [])].sort() });
}

function unsigned(receipt: EventApprovalReceipt): Omit<EventApprovalReceipt, 'signature' | 'revokedAt'> {
  const { signature: _signature, revokedAt: _revokedAt, ...body } = receipt;
  return body;
}

/** Durable, host-owned authority for deliveries between packages. */
export class EventGovernance {
  readonly enabled: boolean;
  readonly profile: string;
  readonly forcedOn: boolean;
  private options: EventGovernanceOptions;
  private grants: readonly EventDeliveryGrant[];
  private receipts = new Map<string, EventApprovalReceipt>();
  private manifestApprovals = new Map<string, EventManifestApproval>();
  private manifestApprovalHistory: EventManifestApproval[] = [];
  private identities = new Map<string, { executionIdentity: string; manifestHash: string | null }>();
  private dataDir: string;
  private privateKey: string;
  private publicKey: string;
  private keyId: string;

  constructor(options: EventGovernanceOptions = {}, workspace = process.cwd()) {
    this.options = options;
    this.grants = (options.grants ?? []).map(grant => Object.freeze({ ...grant }));
    this.enabled = options.enabled === true;
    this.profile = options.profile ?? 'thinkiac';
    this.forcedOn = options.governanceForcedOn === true;
    this.dataDir = options.dataDir ?? path.join(workspace, '.logos', 'event-governance');
    if (!this.enabled) {
      this.privateKey = '';
      this.publicKey = '';
      this.keyId = '';
      return;
    }
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const privatePath = path.join(this.dataDir, 'signing-key.pem');
    const publicPath = path.join(this.dataDir, 'signing-key.pub.pem');
    if (!fs.existsSync(privatePath) || !fs.existsSync(publicPath)) {
      const pair = generateKeyPairSync('ed25519');
      fs.writeFileSync(privatePath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      fs.writeFileSync(publicPath, pair.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });
    }
    this.privateKey = fs.readFileSync(privatePath, 'utf8');
    this.publicKey = fs.readFileSync(publicPath, 'utf8');
    this.keyId = digest(this.publicKey).slice(7, 23);
    this.load();
    this.loadManifestApprovals();
  }

  /**
   * Identidade que o carregador/instalador apresenta para um pacote. Sem ela,
   * a origem é 'unverified' e nunca recebe "sempre". Chamar de novo com uma
   * nova geração invalida recibos amarrados à identidade anterior.
   */
  registerExecutionIdentity(packageName: string, executionIdentity: string, manifestHash?: string | null): void {
    this.identities.set(packageName, { executionIdentity, manifestHash: manifestHash ?? this.identities.get(packageName)?.manifestHash ?? null });
  }

  executionIdentityFor(packageName: string): string {
    const resolved = this.options.resolveExecutionIdentity?.(packageName);
    if (typeof resolved === 'string' && resolved) return resolved;
    if (resolved && typeof resolved === 'object' && resolved.executionIdentity) return resolved.executionIdentity;
    return this.identities.get(packageName)?.executionIdentity ?? 'unverified';
  }

  manifestHashFor(packageName: string): string | null {
    const resolved = this.options.resolveExecutionIdentity?.(packageName);
    if (resolved && typeof resolved === 'object' && resolved.manifestHash) return resolved.manifestHash;
    return this.identities.get(packageName)?.manifestHash ?? null;
  }

  private verified(request: Pick<EventDeliveryRequest, 'executionIdentity'>): boolean {
    return request.executionIdentity !== '' && request.executionIdentity !== 'unverified';
  }

  createRequest(input: Omit<EventDeliveryRequest, 'deliveryId' | 'payloadHash' | 'occurredAt' | 'executionIdentity' | 'manifestHash'> & { payload: any; executionIdentity?: string; manifestHash?: string | null }): EventDeliveryRequest {
    const { payload, delegation, executionIdentity, manifestHash, ...rest } = input;
    const identity = executionIdentity ?? this.executionIdentityFor(input.source);
    return Object.freeze({
      ...rest, ...(delegation ? { delegation } : {}),
      executionIdentity: identity,
      manifestHash: manifestHash ?? this.manifestHashFor(input.source),
      deliveryId: randomUUID(), payloadHash: digest(payload), occurredAt: new Date().toISOString(),
    });
  }

  /**
   * Aprovação em bloco na instalação: antes de instalar, o dono aprova o
   * manifesto de eventos do pacote (emite, assina, tools). Registra a
   * identidade apresentada pelo instalador e a aprovação do manifesto, para
   * que entregas cobertas por ele não peçam prompt em runtime. Um pacote que
   * muda o manifesto volta para aprovação: a aprovação antiga é revogada e
   * recibos amarrados ao hash antigo deixam de valer.
   */
  approveInstall(manifest: EventInstallManifest, opts: { grantedBy?: string; executionIdentity?: string } = {}): EventManifestApproval {
    if (!this.enabled) throw new Error('Event governance is disabled for this profile; install approval does not apply');
    const manifestHash = hashEventManifest(manifest);
    const executionIdentity = opts.executionIdentity ?? this.executionIdentityFor(manifest.package);
    const previous = this.manifestApprovals.get(manifest.package);
    if (previous && !previous.revokedAt && previous.manifestHash !== manifestHash) {
      previous.revokedAt = new Date().toISOString();
      this.audit('revoked', null, { package: manifest.package, reason: 'manifest-changed', manifestHash: previous.manifestHash });
    }
    // Sem freeze aqui: a aprovação antiga é mutada na revogação por mudança
    // de manifesto; listManifestApprovals() devolve cópias congeladas.
    const approval: EventManifestApproval = {
      package: manifest.package, manifestHash, executionIdentity,
      emits: [...manifest.emits], subscribes: [...manifest.subscribes],
      tools: [...(manifest.tools ?? [])],
      grantedBy: opts.grantedBy ?? this.options.issuer ?? 'local-user',
      grantedAt: new Date().toISOString(), revokedAt: null,
    };
    this.manifestApprovals.set(manifest.package, approval);
    this.manifestApprovalHistory.push(approval);
    this.registerExecutionIdentity(manifest.package, executionIdentity, manifestHash);
    this.persistManifestApprovals();
    this.audit('approved', null, { package: manifest.package, manifestHash, scope: 'install', emits: approval.emits, subscribes: approval.subscribes, tools: approval.tools });
    return approval;
  }

  /** A instalação deste manifesto (neste hash) continua aprovada? */
  isManifestApproved(packageName: string, manifestHash?: string | null): boolean {
    const approval = this.manifestApprovals.get(packageName);
    if (!approval || approval.revokedAt) return false;
    return manifestHash === undefined || approval.manifestHash === manifestHash;
  }

  listManifestApprovals(): ReadonlyArray<Readonly<EventManifestApproval>> {
    // Histórico (inclui aprovações revogadas por mudança de manifesto).
    return [...this.manifestApprovalHistory].map(item => Object.freeze({ ...item }));
  }

  async authorize(request: EventDeliveryRequest): Promise<boolean> {
    if (!this.enabled || request.source === request.target || request.source === 'system' || request.target === 'system') return true;
    // Exceção única do kernel: eventos logos:* nunca pedem prompt.
    if (request.event === 'logos:*' || request.event.startsWith('logos:')) {
      this.audit('decision', request, { choice: 'kernel-exception' });
      return true;
    }
    const grant = this.grants.find(grant =>
      grant.source === request.source && grant.target === request.target &&
      grant.operation === request.operation && (grant.event === request.event || grant.event === '*'));
    if (grant) {
      this.audit('decision', request, { choice: 'host-grant' });
      return true;
    }
    const receipt = this.findReusableReceipt(request);
    if (receipt) {
      this.audit('receipt-reuse', request, { receiptId: receipt.receiptId, scope: receipt.scope });
      return true;
    }
    if (this.manifestCovers(request)) {
      this.audit('manifest-reuse', request, { choice: 'install-approval' });
      return true;
    }
    const verified = this.verified(request);
    const choice = await this.options.prompt?.(Object.freeze({ ...request, suggestedScope: 'pair' as const, verified })) ?? 'deny';
    if (choice === 'deny') {
      this.audit('decision', request, { choice: 'deny' });
      return false;
    }
    // 'flow' é escolha legada (pré-Fase 2): vale só para a entrega corrente.
    const normalized: EventApprovalChoice = choice === 'flow' ? 'once' : choice;
    if (normalized !== 'once' && normalized !== 'package' && normalized !== 'pair') {
      this.audit('decision', request, { choice: 'deny', reason: 'invalid-choice', received: String(choice) });
      return false;
    }
    if ((normalized === 'package' || normalized === 'pair') && !verified) {
      // Rebaixamento explícito, nunca silencioso: o recibo sai once e a
      // auditoria registra o escopo pedido e o motivo.
      this.audit('decision', request, { choice: 'once', requestedScope: normalized, effectiveScope: 'once', reason: 'unverified-source' });
      this.approve(request, 'once');
      return true;
    }
    if ((normalized === 'package' || normalized === 'pair') && !request.manifestHash) {
      // Origem verificada, mas sem manifesto conhecido: não há como amarrar
      // o "sempre" ao que foi aprovado, então degrada para once com registro
      // — o prompt nunca lança; só approve() direto exige o hash.
      this.audit('decision', request, { choice: 'once', requestedScope: normalized, effectiveScope: 'once', reason: 'missing-manifest-hash' });
      this.approve(request, 'once');
      return true;
    }
    this.audit('decision', request, { choice: normalized, ...(choice === 'flow' ? { requestedScope: 'flow', reason: 'legacy-flow-choice' } : {}) });
    this.approve(request, normalized);
    return true;
  }

  /**
   * Um recibo v3 reutilizável autoriza a entrega quando: não revogado, com
   * assinatura válida para esta instância, mesma identidade de execução,
   * mesmo manifesto (obrigatório no recibo — um recibo reutilizável sem
   * `manifestHash`, por exemplo persistido antes desta exigência, nunca
   * autoriza entrega nova), mesma cadeia de delegação (quando a entrega é
   * delegada) e escopo compatível — `pair` vale para o mesmo evento + origem
   * + destino + operação; `package` vale para qualquer evento da mesma
   * origem + destino + operação. Recibos `once` e recibos v1/v2 nunca
   * autorizam entregas novas: são registro histórico.
   */
  private findReusableReceipt(request: EventDeliveryRequest): EventApprovalReceipt | null {
    for (const receipt of this.receipts.values()) {
      if (receipt.receiptVersion !== 3 || receipt.revokedAt) continue;
      if (receipt.scope !== 'package' && receipt.scope !== 'pair') continue;
      if (!receipt.manifestHash) continue;
      if (receipt.executionIdentity !== request.executionIdentity) continue;
      if (receipt.manifestHash !== request.manifestHash) continue;
      if (receipt.sourcePackage !== request.source || receipt.targetPackage !== request.target) continue;
      if (receipt.operation !== request.operation) continue;
      if (receipt.scope === 'pair' && receipt.event !== request.event) continue;
      if (request.delegation) {
        if (!receipt.delegationHash || receipt.delegationHash !== digest(request.delegation)) continue;
      } else if (receipt.delegationHash) {
        continue;
      }
      if (!this.verify(receipt)) continue;
      return receipt;
    }
    return null;
  }

  /**
   * Aprovação em bloco da instalação cobre a entrega quando o manifesto
   * aprovado da origem lista o evento em `emits` (ou o da destino em
   * `subscribes`), com o mesmo hash de manifesto e a mesma identidade de
   * execução. Fases de extensão (before/after/transform) não são cobertas:
   * transformar uma resposta tipada pede recibo, grant ou prompt.
   */
  private manifestCovers(request: EventDeliveryRequest): boolean {
    if (request.operation === 'extension-before' || request.operation === 'extension-transform' || request.operation === 'extension-after') return false;
    if (!request.manifestHash) return false;
    const sourceApproval = this.manifestApprovals.get(request.source);
    if (sourceApproval && !sourceApproval.revokedAt && sourceApproval.manifestHash === request.manifestHash &&
      sourceApproval.executionIdentity === request.executionIdentity && sourceApproval.emits.includes(request.event)) return true;
    // O lado destino é checado com o manifesto registrado do destino — o
    // hash da origem (request.manifestHash) não vale para ele.
    const targetApproval = this.manifestApprovals.get(request.target);
    if (targetApproval && !targetApproval.revokedAt && targetApproval.manifestHash === this.manifestHashFor(request.target) &&
      targetApproval.executionIdentity === this.executionIdentityFor(request.target) && targetApproval.subscribes.includes(request.event)) return true;
    return false;
  }

  auditCallDenial(source: string, event: string): void {
    if (this.enabled) this.audit('decision', null, { source, event, choice: 'deny', reason: 'active-call-policy' });
  }

  /**
   * Emite um recibo v3. Escopos reutilizáveis (`package`/`pair`) exigem
   * origem verificada **e** hash de manifesto conhecido: sem o hash, o
   * "sempre" não pode ser amarrado ao que foi aprovado. Recibos `once`
   * nunca autorizam entregas novas, então não exigem manifesto — é por
   * eles que o prompt degrada (origem unverified ou manifesto desconhecido).
   */
  approve(request: EventDeliveryRequest, scope: EventApprovalScope, issuer = this.options.issuer ?? 'local-user'): EventApprovalReceipt {
    if (!this.enabled) throw new Error('Event governance is disabled for this profile; approvals do not apply');
    if (scope !== 'once' && !this.verified(request)) throw new TypeError('Reusable approval requires a verified executable generation');
    if ((scope === 'package' || scope === 'pair') && !request.manifestHash) throw new TypeError('Reusable approval requires a manifest hash');
    const now = new Date().toISOString();
    const body = {
      receiptVersion: 3 as const,
      ...(request.delegation ? { delegationHash: digest(request.delegation) } : {}),
      receiptId: randomUUID(), decision: scope, scope,
      event: request.event, sourcePackage: request.source, targetPackage: request.target, operation: request.operation,
      executionIdentity: request.executionIdentity, manifestHash: request.manifestHash ?? null,
      grantedBy: issuer, grantedAt: now,
      issuer, source: request.source, sourceIntegrity: request.sourceIntegrity,
      flowId: null,
      deliveryId: scope === 'once' ? request.deliveryId : null,
      payloadHash: scope === 'once' ? request.payloadHash : null,
      issuedAt: now, keyId: this.keyId,
    };
    // revokedAt fica fora do corpo assinado: a revogação muda o recibo sem
    // invalidar a assinatura (verify() o desconsidera do mesmo jeito).
    const receipt: EventApprovalReceipt = { ...body, revokedAt: null, signature: sign(null, Buffer.from(canonical(body)), this.privateKey).toString('base64url') };
    this.receipts.set(receipt.receiptId, receipt);
    this.persist();
    this.audit('approved', request, { receiptId: receipt.receiptId, scope });
    return Object.freeze({ ...receipt });
  }

  /** Revoga um recibo; a revogação vale imediatamente nas próximas entregas. */
  revoke(receiptId: string, revokedBy?: string): boolean {
    const receipt = this.receipts.get(receiptId);
    if (!receipt || receipt.revokedAt) return false;
    receipt.revokedAt = new Date().toISOString();
    this.persist();
    this.audit('revoked', null, { receiptId, ...(revokedBy ? { revokedBy } : {}) });
    return true;
  }

  /** Revoga todos os recibos e a aprovação de manifesto de um pacote (ex.: manifesto alterado). */
  revokePackage(packageName: string, revokedBy?: string): number {
    let count = 0;
    for (const receipt of this.receipts.values()) {
      if ((receipt.sourcePackage === packageName || receipt.targetPackage === packageName) && !receipt.revokedAt) {
        receipt.revokedAt = new Date().toISOString();
        count++;
      }
    }
    const approval = this.manifestApprovals.get(packageName);
    if (approval && !approval.revokedAt) {
      approval.revokedAt = new Date().toISOString();
      count++;
      this.persistManifestApprovals();
    }
    if (count) {
      this.persist();
      this.audit('revoked', null, { package: packageName, count, ...(revokedBy ? { revokedBy } : {}) });
    }
    return count;
  }

  endFlow(flowId: string): number {
    let count = 0;
    for (const receipt of this.receipts.values()) if (receipt.decision === 'flow' && receipt.flowId === flowId && !receipt.revokedAt) {
      receipt.revokedAt = new Date().toISOString(); count++;
    }
    if (count) this.persist();
    return count;
  }

  list(): ReadonlyArray<Readonly<EventApprovalReceipt>> {
    return [...this.receipts.values()].map(item => Object.freeze({ ...item }));
  }

  /** Tela de aprovações no Shell: o que foi aprovado, por quem, quando, em que escopo — sem payload. */
  listApprovals(): ReadonlyArray<Readonly<EventApprovalRecord>> {
    return [...this.receipts.values()].map(receipt => Object.freeze({
      receiptId: receipt.receiptId,
      scope: receipt.scope ?? (receipt.decision === 'flow' ? 'once' : receipt.decision as EventApprovalScope),
      ...(receipt.event ? { event: receipt.event } : {}),
      sourcePackage: receipt.sourcePackage ?? receipt.source,
      targetPackage: receipt.targetPackage ?? receipt.target ?? '',
      ...(receipt.operation ? { operation: receipt.operation } : {}),
      executionIdentity: receipt.executionIdentity ?? receipt.sourceIntegrity ?? 'unverified',
      grantedBy: receipt.grantedBy ?? receipt.issuer,
      grantedAt: receipt.grantedAt ?? receipt.issuedAt,
      revokedAt: receipt.revokedAt ?? null,
      active: !receipt.revokedAt,
    }));
  }

  verify(receipt: EventApprovalReceipt): boolean {
    if (receipt.keyId !== this.keyId) return false;
    try { return verify(null, Buffer.from(canonical(unsigned(receipt))), this.publicKey, Buffer.from(receipt.signature, 'base64url')); }
    catch { return false; }
  }

  private load(): void {
    const file = path.join(this.dataDir, 'receipts.json');
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const receipt of Array.isArray(parsed) ? parsed : []) if (receipt?.receiptId && this.verify(receipt)) this.receipts.set(receipt.receiptId, receipt);
    } catch { /* fail closed: unreadable receipts grant nothing */ }
  }

  private persist(): void {
    const file = path.join(this.dataDir, 'receipts.json');
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify([...this.receipts.values()], null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  private loadManifestApprovals(): void {
    const file = path.join(this.dataDir, 'manifest-approvals.json');
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const approval of Array.isArray(parsed) ? parsed : []) {
        if (approval?.package && approval?.manifestHash) {
          this.manifestApprovalHistory.push(approval);
          if (!approval.revokedAt) this.manifestApprovals.set(approval.package, approval);
        }
      }
    } catch { /* fail closed: unreadable approvals grant nothing */ }
  }

  private persistManifestApprovals(): void {
    const file = path.join(this.dataDir, 'manifest-approvals.json');
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify([...this.manifestApprovalHistory], null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  private audit(action: string, request: EventDeliveryRequest | null, detail: Record<string, any>): void {
    // Sem payload: só hashes e metadados da decisão.
    fs.appendFileSync(path.join(this.dataDir, 'audit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), action, ...(request ? { deliveryId: request.deliveryId, event: request.event, source: request.source, target: request.target, operation: request.operation, sourceIntegrity: request.sourceIntegrity, executionIdentity: request.executionIdentity, flowId: request.flowId, delegation: request.delegation, payloadHash: request.payloadHash } : {}), ...detail })}\n`, { mode: 0o600 });
  }
}
