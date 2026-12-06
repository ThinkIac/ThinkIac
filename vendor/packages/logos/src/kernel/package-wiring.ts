import type { Container } from './container';
import { normalizePackageContract, type EffectivePackageContract } from './package-contract';
import { getEventCatalog, registerContractEvents, validateManifestEvents } from './event-envelope';
import { externalModulePath } from './external-modules';
import { modulePrimitives } from './module-primitives';

export interface PackageWiringValidation {
  contract: EffectivePackageContract;
  tools: number;
  hooks: number;
}


/** Compatibility preflight for callers of the previous public API. */
export async function validatePackageWiring(container: Container, pkg: any): Promise<PackageWiringValidation> {
 return require(externalModulePath('runtime-compat')).validatePackageWiring(container, modulePrimitives(), pkg);
}

/**
 * Normaliza o contrato de um pacote e registra os `provides.events` dele
 * no catálogo de eventos do perfil (ver `EventCatalog`). Idempotente:
 * registrar o mesmo contrato duas vezes não duplica nada. É o passo que
 * monta o catálogo no boot — o `bootstrap()` chama para todos os pacotes
 * instalados antes de validar qualquer um deles, para que a assinatura de
 * um pacote possa resolver os eventos de outro, seja qual for a ordem.
 */
export function registerPackageEvents(pkg: any): EffectivePackageContract {
  const contract = normalizePackageContract(pkg);
  registerContractEvents(contract.contract);
  return contract;
}

/** Kernel-only validation. Capability modules own resource interpretation. */
export async function validatePackageContract(container: Container, pkg: any): Promise<PackageWiringValidation> {
  let contract: EffectivePackageContract;
  try {
    contract = registerPackageEvents(pkg);
  } catch (err: any) {
    throw new TypeError(`[logos] ${pkg.folder ?? pkg.name ?? 'pacote'}: eventos do manifesto inválidos: ${err.message}`);
  }
  // Assinaturas canônicas do manifesto contra o catálogo do perfil: assinar
  // um evento que nenhum pacote instalado emite, ou um `emits` fora do
  // próprio namespace, nega o pacote (`denied_contract`) em vez de deixar
  // o erro estourar em runtime. Os `provides` são as declarações que
  // montam o catálogo — declarar um evento novo no próprio namespace é
  // válido, não erro.
  const events = validateManifestEvents(contract.contract);
  if (!events.ok) {
    // O pacote não entra: remove os eventos que ele registrou, para o
    // catálogo não anunciar um emissor que não está ativo. Só antes do
    // selo; na ativação tardia o catálogo anterior é restaurado pelo
    // chamador em vez disso.
    if (!getEventCatalog().sealed) {
      try { getEventCatalog().unregisterPackage(contract.contract.package.name); } catch { /* melhor esforço */ }
    }
    throw new TypeError(`[logos] ${pkg.folder ?? pkg.name ?? 'pacote'}: eventos canônicos inválidos no manifesto: ${events.errors.join('; ')}`);
  }
  const result = { contract, tools: 0, hooks: 0 };
  await container.bus.emitStrict('logos:package:validating', { pkg, result });
  return result;
}
