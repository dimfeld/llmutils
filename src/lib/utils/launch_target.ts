// The values of a host selector that also offers managed machine providers.

import type { ManagedMachineProvider } from '$tim/configSchema.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';

const PROVIDER_PREFIX = 'provider:';

export function providerOptionValue(provider: ManagedMachineProvider): string {
  return `${PROVIDER_PREFIX}${provider}`;
}

/** The provider of an option value, or null when the value is not a provider. */
export function parseProviderOptionValue(value: string): ManagedMachineProvider | null {
  return (
    (Object.keys(MANAGED_PROVIDER_LABELS) as ManagedMachineProvider[]).find(
      (provider) => providerOptionValue(provider) === value
    ) ?? null
  );
}
