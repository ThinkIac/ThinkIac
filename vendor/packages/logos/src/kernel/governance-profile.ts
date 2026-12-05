// kernel/governance-profile.ts — em que perfil a governança de eventos vale.
//
// Regra da Fase 2 (#81): a governança vem ligada por padrão no perfil
// ThinkIac; desligar é decisão explícita, restrita a perfis nomeados e
// visíveis de dev/teste. Não existe flag silenciosa por pacote: não há
// `enabled: false` por pacote nem override por manifesto.
//
//   - 'thinkiac' | 'default' → ligada. Um `enabled: false` aqui é ignorado
//     e marcado como `governanceForcedOn`, para o boot registrar a decisão.
//   - 'dev' | 'test' → desligada, e o desligamento fica visível no perfil
//     ativo (o Container expõe `eventGovernance.profile`).
//   - qualquer outro nome → erro: um perfil com erro de digitação nunca
//     pode desligar a governança sem ninguém perceber.

import type { EventGovernanceOptions } from './event-governance';

export type GovernanceProfileName = 'thinkiac' | 'default' | 'dev' | 'test';

export type ResolvedGovernanceOptions = EventGovernanceOptions & {
  profile: GovernanceProfileName;
};

const DISABLED_PROFILES: readonly string[] = ['dev', 'test'];
const ENABLED_PROFILES: readonly string[] = ['thinkiac', 'default'];

export function resolveEventGovernanceOptions(input: {
  profile?: string;
  eventGovernance?: EventGovernanceOptions;
} = {}): ResolvedGovernanceOptions {
  const profile = (input.profile ?? 'thinkiac') as GovernanceProfileName;
  const overrides = input.eventGovernance ?? {};
  if (DISABLED_PROFILES.includes(profile)) {
    // Perfil nomeado e visível de dev/teste: desligar é decisão explícita.
    return { ...overrides, enabled: false, profile };
  }
  if (ENABLED_PROFILES.includes(profile)) {
    const forcedOn = overrides.enabled === false;
    return { ...overrides, enabled: true, profile, ...(forcedOn ? { governanceForcedOn: true } : {}) };
  }
  throw new TypeError(`[logos] perfil de governança desconhecido: "${profile}" (esperado: thinkiac, default, dev ou test)`);
}
