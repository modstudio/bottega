// concern: release checkout resolution
/** Resolves checkout-backed release inputs from the command's working directory. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'
import { projectByName } from '../project/projects.ts'

export type ReleaseCheckoutRootFacts = {
  workingDirectory: string
  gitToplevel: string | null
  packageName: string | null
  registeredCheckoutPath: string | null
}

export type ReleaseCheckoutRootDecision =
  | { ok: true; root: string }
  | { ok: false; refusal: Refusal }

export type ReleaseCheckoutRootDependencies = {
  gitToplevel?: (workingDirectory: string) => string | null
  packageName?: (root: string) => string | null
  registeredCheckoutPath?: () => string | null
}

/** Decide whether the working directory belongs to a checkout holding release inputs. */
export function releaseCheckoutRootDecision(
  facts: ReleaseCheckoutRootFacts,
): ReleaseCheckoutRootDecision {
  if (facts.gitToplevel && facts.packageName === PLATFORM_SLUG) {
    return { ok: true, root: facts.gitToplevel }
  }
  return {
    ok: false,
    refusal: refusal(
      'release.checkout-not-found',
      `cannot find a ${PLATFORM_NAME} checkout from working directory ${facts.workingDirectory}`,
      {
        kind: 'edit',
        text: facts.registeredCheckoutPath
          ? `run it from inside ${facts.registeredCheckoutPath}`
          : `run it from inside a ${PLATFORM_NAME} checkout`,
      },
    ),
  }
}

function packageName(root: string): string | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    if (!value || typeof value !== 'object') return null
    const name = (value as Record<string, unknown>).name
    return typeof name === 'string' ? name : null
  } catch {
    return null
  }
}

function registeredCheckoutPath(): string | null {
  try {
    return projectByName(PLATFORM_SLUG)?.path ?? null
  } catch {
    return null
  }
}

/** Gather checkout facts and return the checkout that the release verb may read or write. */
export function releaseCheckoutRoot(
  workingDirectory: string,
  dependencies: ReleaseCheckoutRootDependencies = {},
): string {
  const topLevel = (dependencies.gitToplevel ?? gitToplevel)(workingDirectory)
  let registeredPath: string | null = null
  try {
    registeredPath = (dependencies.registeredCheckoutPath ?? registeredCheckoutPath)()
  } catch {
    // The register only improves the remedy; checkout resolution does not require it.
  }
  const decision = releaseCheckoutRootDecision({
    workingDirectory,
    gitToplevel: topLevel,
    packageName: topLevel ? (dependencies.packageName ?? packageName)(topLevel) : null,
    registeredCheckoutPath: registeredPath,
  })
  if (!decision.ok) throw new Error(renderRefusal(decision.refusal))
  return decision.root
}
