/** Hub refusal-builder module allowlists, split from the hub manifest to respect its ceiling. */
export const hubRefusalModuleSpecs = [
  {
    file: 'hub/src/machine-identity-refusal.ts',
    allowed: ['../../shared/brand.ts', '../../shared/refusal.ts'],
  },
]
