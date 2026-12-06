import type { AuthorityPrincipal } from './access-controller';
import type { PackageContractV1 } from './package-contract';

export type EventReachOperation = 'publish' | 'subscribe' | 'transform' | 'veto' | 'request';

export class EventPermissionRequiredError extends Error {
  readonly code = 'EVENT_PERMISSION_REQUIRED';
  readonly package: string;
  readonly event: string;
  readonly requestedEvent: string;

  constructor(packageName: string, event: string, requestedEvent: string) {
    super(`Package ${packageName} requires permission to call ${event}`);
    this.name = 'EventPermissionRequiredError';
    this.package = packageName;
    this.event = event;
    this.requestedEvent = requestedEvent;
  }
}

export type ResolveEventContract = (principal: AuthorityPrincipal) => PackageContractV1 | null;

export function eventCallAllowed(contract: PackageContractV1, event: string): boolean {
  const policy = contract.eventCalls;
  return policy === null || policy === '*' || event.startsWith(`${contract.package.name}::`) || policy.includes(event);
}

function declarationMatches(declaration: string, event: string): boolean {
  if (declaration === event || declaration === '*') return true;
  if (declaration.endsWith(':*')) return event.startsWith(`${declaration.slice(0, -2)}:`);
  if (declaration.startsWith('*:')) return event.endsWith(`:${declaration.slice(2)}`);
  return false;
}

/**
 * `$` em deny por padrão (publish/subscribe/transform/veto/request).
 *
 * - Sem lista `$` (`eventCalls === null`): valem os legados — nada muda.
 * - `"$": "*"` remove a restrição.
 * - Com lista `$`: o pacote só alcança o próprio namespace (`<pacote>:*`,
 *   incluindo as chamadas `<pacote>::...`), os nomes exatos da lista `$` e
 *   os nomes exatos declarados no manifesto para a operação (`emits` =
 *   `provides.events`, `subscribes` = `permissions.events.subscribe`, e
 *   assim por diante). Eventos do kernel (`logos:*`) são exceção.
 * - O padrão é negado quando é mais amplo que a declaração: assinar `*` ou
 *   `tasks:*` exige a declaração correspondente, não um único nome.
 *
 * A lista `$` é o interruptor; o conteúdo dela continua valendo para as
 * chamadas `$()` (ver `eventCallAllowed`). A negação aqui não pode ser
 * superada pela governança de entrega — ver `EventBus.enforce`.
 */
export function eventReachAllowed(contract: PackageContractV1, event: string, operation: EventReachOperation): boolean {
  const policy = contract.eventCalls;
  if (policy === null || policy === '*') return true;
  const pkg = contract.package.name;
  if (event.startsWith('logos:')) return true;
  if (event.startsWith(`${pkg}:`)) return true;
  if (Array.isArray(policy) && policy.includes(event)) return true;
  const declared = operation === 'publish' ? contract.provides.events
    : operation === 'subscribe' ? contract.permissions.events.subscribe
    : operation === 'transform' ? contract.permissions.events.transform
    : operation === 'veto' ? contract.permissions.events.veto
    : contract.permissions.events.request;
  return (declared ?? []).some(entry => declarationMatches(entry, event));
}
