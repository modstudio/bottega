// concern: release checkout resolution
/** Resolves checkout-backed release inputs from the command's working directory. */

import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { isCheckoutRoot } from '../../../shared/install-root.ts'
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'
import { projectByName } from '../project/projects.ts'

export type ReleaseCheckoutRootFacts = {
  workingDirectory: string
  gitToplevel: string | null
  gitToplevelIsCheckout: boolean
  registeredCheckoutPath: string | null
}

export type ReleaseCheckoutRootDecision =
  | { ok: true; root: string }
  | { ok: false; refusal: Refusal }

export type ReleaseCheckoutRootDependencies = {
  gitToplevel?: (workingDirectory: string) => string | null
  isCheckoutRoot?: (root: string) => boolean
  registeredCheckoutPath?: () => string | null
}

/** Whether the gathered git facts identify a checkout holding release inputs. */
export function releaseCheckoutRootFactsAccept(
  facts: Pick<ReleaseCheckoutRootFacts, 'gitToplevel' | 'gitToplevelIsCheckout'>,
): facts is { gitToplevel: string; gitToplevelIsCheckout: true } {
  return Boolean(facts.gitToplevel && facts.gitToplevelIsCheckout)
}

/** Decide whether the working directory belongs to a checkout holding release inputs. */
export function releaseCheckoutRootDecision(
  facts: ReleaseCheckoutRootFacts,
): ReleaseCheckoutRootDecision {
  if (releaseCheckoutRootFactsAccept(facts)) {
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

function registeredCheckoutPath(): string | null {
  return projectByName(PLATFORM_SLUG)?.path ?? null
}

/** Gather checkout facts and return the checkout that the release verb may read or write. */
export function releaseCheckoutRoot(
  workingDirectory: string,
  dependencies: ReleaseCheckoutRootDependencies = {},
): string {
  const topLevel = (dependencies.gitToplevel ?? gitToplevel)(workingDirectory)
  const facts: ReleaseCheckoutRootFacts = {
    workingDirectory,
    gitToplevel: topLevel,
    gitToplevelIsCheckout: Boolean(
      topLevel && (dependencies.isCheckoutRoot ?? isCheckoutRoot)(topLevel),
    ),
    registeredCheckoutPath: null,
  }
  if (!releaseCheckoutRootFactsAccept(facts)) {
    try {
      facts.registeredCheckoutPath = (
        dependencies.registeredCheckoutPath ?? registeredCheckoutPath
      )()
    } catch {
      // The register only improves the remedy; checkout resolution does not require it.
    }
  }
  const decision = releaseCheckoutRootDecision(facts)
  if (!decision.ok) throw new Error(renderRefusal(decision.refusal))
  return decision.root
}
