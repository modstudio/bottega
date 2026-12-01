import { describe, expect, test } from 'bun:test'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import {
  releaseCheckoutRoot,
  releaseCheckoutRootDecision,
  releaseCheckoutRootFactsAccept,
} from './release-checkout-root.ts'

test('release checkout facts accept only a checkout git toplevel', () => {
  expect(
    releaseCheckoutRootFactsAccept({
      gitToplevel: '/work/tree',
      gitToplevelIsCheckout: true,
    }),
  ).toBe(true)
  expect(
    releaseCheckoutRootFactsAccept({
      gitToplevel: null,
      gitToplevelIsCheckout: false,
    }),
  ).toBe(false)
})

describe('release checkout root decision', () => {
  test('accepts a git toplevel whose package is the platform', () => {
    expect(
      releaseCheckoutRootDecision({
        workingDirectory: '/work/tree/subdirectory',
        gitToplevel: '/work/tree',
        gitToplevelIsCheckout: true,
        registeredCheckoutPath: '/registered/tree',
      }),
    ).toEqual({ ok: true, root: '/work/tree' })
  })

  test('names the cwd and registered checkout when git has no toplevel', () => {
    const decision = releaseCheckoutRootDecision({
      workingDirectory: '/release/install',
      gitToplevel: null,
      gitToplevelIsCheckout: false,
      registeredCheckoutPath: '/registered/tree',
    })
    expect(decision).toMatchObject({
      ok: false,
      refusal: {
        code: 'release.checkout-not-found',
        condition: `cannot find a ${PLATFORM_NAME} checkout from working directory /release/install`,
        remedies: [{ kind: 'edit', text: 'run it from inside /registered/tree' }],
      },
    })
  })

  test('refuses a git toplevel belonging to another package', () => {
    expect(
      releaseCheckoutRootDecision({
        workingDirectory: '/other/repository',
        gitToplevel: '/other/repository',
        gitToplevelIsCheckout: false,
        registeredCheckoutPath: null,
      }).ok,
    ).toBe(false)
  })

  test('uses the generic checkout remedy when the register is unavailable', () => {
    const decision = releaseCheckoutRootDecision({
      workingDirectory: '/release/install',
      gitToplevel: null,
      gitToplevelIsCheckout: false,
      registeredCheckoutPath: null,
    })
    expect(decision).toMatchObject({
      ok: false,
      refusal: {
        remedies: [{ kind: 'edit', text: `run it from inside a ${PLATFORM_NAME} checkout` }],
      },
    })
  })
})

test('release checkout adapter gathers facts through its injectable seam', () => {
  expect(
    releaseCheckoutRoot('/caller', {
      gitToplevel: () => '/linked/tree',
      isCheckoutRoot: () => true,
      registeredCheckoutPath: () => null,
    }),
  ).toBe('/linked/tree')
})

test('release checkout adapter does not read the register for an accepted checkout', () => {
  let registerRead = false
  expect(
    releaseCheckoutRoot('/caller', {
      gitToplevel: () => '/linked/tree',
      isCheckoutRoot: () => true,
      registeredCheckoutPath: () => {
        registerRead = true
        return '/registered/tree'
      },
    }),
  ).toBe('/linked/tree')
  expect(registerRead).toBe(false)
})

test('release checkout adapter drops a register read failure from the generic remedy', () => {
  expect(() =>
    releaseCheckoutRoot('/caller', {
      gitToplevel: () => null,
      registeredCheckoutPath: () => {
        throw new Error('store unavailable')
      },
    }),
  ).toThrow(`cleared by: run it from inside a ${PLATFORM_NAME} checkout`)
})
