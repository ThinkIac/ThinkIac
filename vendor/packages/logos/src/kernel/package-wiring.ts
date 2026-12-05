import type { Container } from './container';
import { normalizePackageContract, type EffectivePackageContract } from './package-contract';
import { validateManifestEvents } from './event-envelope';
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

/** Kernel-only validation. Capability modules own resource interpretation. */
export async function validatePackageContract(container: Container, pkg: any): Promise<PackageWiringValidation> {
  const contract = normalizePackageContract(pkg);
  // Eventos canônicos do manifesto contra o catálogo selado: um nome fora do
  // catálogo, ou um `emits` fora do próprio namespace, nega o pacote
  // (`denied_contract`) em vez de deixar o erro estourar em runtime.
  const events = validateManifestEvents(contract.contract);
  if (!events.ok) {
    throw new TypeError(`[logos] ${pkg.folder ?? pkg.name ?? 'pacote'}: eventos canônicos inválidos no manifesto: ${events.errors.join('; ')}`);
  }
  const result = { contract, tools: 0, hooks: 0 };
  await container.bus.emitStrict('logos:package:validating', { pkg, result });
  return result;
}
