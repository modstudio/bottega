import { describe, expect, test } from 'bun:test'
import { canonFindingsRefusal, canonFindingWarnings } from '../doc/doc-write-allowed.ts'
import { composeCanonRows } from './canon-hydrate.ts'
import {
  decideCanonRemoval,
  decideNextCanonSet,
  decideUserCanonImport,
  userCanonLint,
} from './canon-write-gate.ts'

const inputs = { trackedPaths: [], packageScripts: [], sourceTexts: [] }

test('user canon lint measures the entry with its longest generated reference index', () => {
  const findings = userCanonLint([
    { slug: 'AGENTS.md', body: 'a'.repeat(16 * 1024 - 100) },
    {
      slug: '.agents/reference/long.md',
      body: '---\ndescription: A reference description long enough to exceed the entry budget\n---\n',
    },
  ]).findings
  expect(findings.map(({ rule }) => rule)).toContain('canon/size-entry')
})

test('user canon lint skips repository rules but keeps other personal canon rules', () => {
  const findings = userCanonLint([
    {
      slug: '.agents/reference/servers.md',
      body: [
        '---',
        'description: Server inventory',
        '---',
        '',
        'Current on 2026-12-11.',
        '`notes/servers.md` `notes/servers.md:setUp` `notes/servers.md#access`',
        '`STARSHIP_USER` `bun run deploy-all`',
      ].join('\n'),
    },
    {
      slug: '.agents/contexts/x.md',
      body: '---\ndescription: Personal context\npaths: [notes/**]\n---\n\nCurrent guidance.\n',
    },
  ]).findings

  const rules = findings.map(({ rule }) => rule)
  expect(rules).not.toContain('canon/context-path-glob')
  expect(rules).not.toContain('canon/reference-path')
  expect(rules).not.toContain('canon/reference-code')
  expect(rules).not.toContain('canon/reference-script')
  expect(rules).toContain('canon/date')
})

test('user canon lint checks same-document headings', () => {
  const findings = userCanonLint([
    {
      slug: '.agents/reference/x.md',
      body: '---\ndescription: Personal reference\n---\n\nSee [the rule](#missing-heading).\n',
    },
  ]).findings

  expect(findings).toContainEqual(expect.objectContaining({ rule: 'canon/reference-heading' }))
})

test('user canon lint checks line anchors on repository-independent paths', () => {
  const findings = userCanonLint([
    {
      slug: '.agents/reference/x.md',
      body: '---\ndescription: Personal reference\n---\n\nSee `progress.json:12`.\n',
    },
  ]).findings

  expect(findings).toContainEqual(expect.objectContaining({ rule: 'canon/line-anchor' }))
})

describe('decideNextCanonSet', () => {
  test('refuses an introduced history line', () => {
    const findings = decideNextCanonSet({
      ...inputs,
      current: [{ slug: 'AGENTS.md', body: 'Current rule.' }],
      next: [{ slug: 'AGENTS.md', body: 'Current rule.\nIt used to be different.' }],
    })
    expect(findings.map(({ rule }) => rule)).toContain('canon/history')
  })

  test('allows removing a numeral', () => {
    expect(
      decideNextCanonSet({
        ...inputs,
        current: [{ slug: 'AGENTS.md', body: 'Keep 123 items.' }],
        next: [{ slug: 'AGENTS.md', body: 'Keep items.' }],
      }),
    ).toEqual([])
  })

  test('refuses growth of an already over-cap file', () => {
    const current = `${'x'.repeat(16_385)}\n`
    const findings = decideNextCanonSet({
      ...inputs,
      current: [{ slug: 'AGENTS.md', body: current }],
      next: [{ slug: 'AGENTS.md', body: `${current}more` }],
    })
    expect(findings.map(({ rule }) => rule)).toContain('canon/size-entry')
  })

  test('counts repository and user entry rows in the combined always-on budget', () => {
    const body = 'x'.repeat(16_000)
    const rule = { slug: '.agents/rules/example.md', body: 'x'.repeat(1_000) }
    const composed = composeCanonRows(
      [{ subject: null, slug: 'AGENTS.md', body }],
      [{ subject: null, owner: 'user-1', slug: 'AGENTS.md', body }],
      [],
    ).map(({ slug, body: rowBody }) => ({ slug, body: rowBody }))
    const findings = decideNextCanonSet({
      ...inputs,
      current: [{ slug: 'AGENTS.md', body }, rule],
      next: [...composed, rule],
    })
    expect(findings.map(({ rule }) => rule)).toContain('canon/size-always-on')
  })

  test('skips context path glob checks without tree facts and applies them with tree facts', () => {
    const context = {
      slug: '.agents/contexts/example.md',
      body: '---\ndescription: Example context\npaths: [missing/**]\n---\n\nCurrent rule.\n',
    }
    expect(decideNextCanonSet({ current: [], next: [context] })).toEqual([])
    expect(
      decideNextCanonSet({
        ...inputs,
        current: [],
        next: [context],
      }),
    ).toContainEqual(expect.objectContaining({ rule: 'canon/context-path-glob' }))
  })

  test('checks line anchors without supplied tree facts', () => {
    const findings = decideNextCanonSet({
      current: [],
      next: [{ slug: 'AGENTS.md', body: 'See `AGENTS.md:12`.\n' }],
    })

    expect(findings).toContainEqual(expect.objectContaining({ rule: 'canon/line-anchor' }))
  })
})

describe('decideCanonRemoval', () => {
  const target = { slug: '.agents/reference/target.md', body: '# Target\n' }
  const citer = {
    slug: 'AGENTS.md',
    body: 'Read [the target](.agents/reference/target.md).\n',
  }

  test('refuses removing a row cited by another canon row and names the citer', () => {
    const findings = decideCanonRemoval({
      current: [citer, target],
      next: [citer],
    })

    expect(findings).toContainEqual(
      expect.objectContaining({
        file: 'AGENTS.md',
        line: 1,
        rule: 'canon/reference-path',
        message: expect.stringContaining('.agents/reference/target.md'),
      }),
    )
  })

  test('allows removing an uncited row', () => {
    expect(
      decideCanonRemoval({
        current: [{ slug: 'AGENTS.md', body: 'Current guidance.\n' }, target],
        next: [{ slug: 'AGENTS.md', body: 'Current guidance.\n' }],
      }),
    ).toEqual([])
  })

  test('refuses removing a row cited only by a workflow step and names the step', () => {
    const findings = decideCanonRemoval({
      current: [target],
      next: [],
      workflowSteps: [
        { slug: 'verify', body: 'Read [the target](.agents/reference/target.md).\n' },
      ],
    })

    expect(findings).toContainEqual(
      expect.objectContaining({
        file: 'workflow step verify',
        line: 1,
        rule: 'canon/reference-path',
        message: expect.stringContaining('.agents/reference/target.md'),
      }),
    )
  })

  test('pre-existing workflow rot does not block an unrelated removal', () => {
    expect(
      decideCanonRemoval({
        current: [target],
        next: [],
        workflowSteps: [
          { slug: 'verify', body: 'Read [the missing file](missing/reference.md).\n' },
        ],
      }),
    ).toEqual([])
  })
})

describe('decideUserCanonImport', () => {
  const prose = (minimum: number) => {
    const sentence = 'Keep this rule current.\n'
    return sentence.repeat(Math.ceil(minimum / sentence.length))
  }
  const rule = (minimum: number) =>
    `---\ndescription: A personal rule\nalways: true\n---\n${prose(minimum)}`

  test('allows an empty owner to bootstrap and returns all findings', () => {
    const decision = decideUserCanonImport({
      current: [],
      next: [{ slug: 'AGENTS.md', body: 'Keep 123 things. It used to differ.' }],
    })
    expect(decision.bootstrap).toBe(true)
    expect(decision.findings.map(({ rule }) => rule)).toContain('canon/numeral')
    expect(decision.findings.map(({ rule }) => rule)).toContain('canon/history')
  })

  test('allows a personal reference row to cite repository-shaped names', () => {
    const decision = decideUserCanonImport({
      current: [],
      next: [
        {
          slug: '.agents/reference/mcp-scoping.md',
          body: '---\ndescription: MCP scoping\n---\n\nUse `.mcp.json` with `STARSHIP_USER`.\n',
        },
      ],
    })

    expect(decision.findings).toEqual([])
  })

  test('does not bootstrap a non-empty owner and returns introduced findings', () => {
    const decision = decideUserCanonImport({
      current: [{ slug: 'AGENTS.md', body: 'Current rule.' }],
      next: [{ slug: 'AGENTS.md', body: 'Current rule. It used to differ.' }],
    })
    expect(decision.bootstrap).toBe(false)
    expect(decision.findings.map(({ rule }) => rule)).toContain('canon/history')
  })

  test('refuses an oversized user reference row at write', () => {
    const decision = decideUserCanonImport({
      current: [{ slug: 'AGENTS.md', body: 'Current rule.' }],
      next: [
        { slug: 'AGENTS.md', body: 'Current rule.' },
        { slug: '.agents/reference/large.md', body: 'x'.repeat(16 * 1024 + 1) },
      ],
    })
    expect(decision.findings).toContainEqual(
      expect.objectContaining({ rule: 'canon/size-reference' }),
    )
    expect(canonFindingsRefusal(decision.findings)).not.toBeNull()
  })

  test('reports a clock time as a warning without refusing the user canon decision', () => {
    const decision = decideUserCanonImport({
      current: [{ slug: 'AGENTS.md', body: 'Current rule.' }],
      next: [{ slug: 'AGENTS.md', body: 'Current rule. Run from 11 PM to 7 AM US Eastern.' }],
    })
    expect(canonFindingsRefusal(decision.findings)).toBeNull()
    expect(canonFindingWarnings(decision.findings)).toContainEqual(
      expect.stringMatching(/AGENTS\.md:1 canon\/numeral .*11/),
    )
  })

  test('bootstrap reports imported findings but not pre-existing surrounding findings', () => {
    const decision = decideUserCanonImport({
      current: [],
      next: [{ slug: 'AGENTS.md', body: 'A clean personal rule.' }],
      surroundings: [
        {
          global: [{ slug: '.agents/rules/global.md', body: 'Keep 123 global things.' }],
          project: [],
        },
      ],
    })
    expect(decision.bootstrap).toBe(true)
    expect(decision.findings.map(({ rule }) => rule)).not.toContain('canon/numeral')
  })

  test('non-empty imports inspect each row before mapped deletions can hide a finding', () => {
    const decision = decideUserCanonImport({
      current: [{ slug: '.agents/rules/old.md', body: 'It used to differ.' }],
      next: [{ slug: '.agents/rules/new.md', body: 'It used to differ.' }],
    })
    expect(decision.bootstrap).toBe(false)
    expect(decision.findings.map(({ rule }) => rule)).toContain('canon/history')
  })

  test('allows user always-on canon past the repository total under the harness limit', () => {
    const rows = [
      { slug: 'AGENTS.md', body: prose(15_000) },
      { slug: '.agents/rules/alpha.md', body: rule(7_000) },
      { slug: '.agents/rules/bravo.md', body: rule(7_000) },
      { slug: '.agents/rules/charlie.md', body: rule(7_000) },
    ]
    const decision = decideUserCanonImport({
      current: [],
      next: rows,
    })
    expect(decision.findings).toEqual([])
    expect(
      decideNextCanonSet({ ...inputs, current: rows.slice(0, 3), next: rows }).map(
        ({ rule }) => rule,
      ),
    ).toContain('canon/size-always-on')
  })

  test('reports a harness-load finding when user canon crosses the combined limit', () => {
    const rules = Array.from({ length: 20 }, (_, index) => ({
      slug: `.agents/rules/rule-${String.fromCharCode(97 + index)}.md`,
      body: rule(7_500),
    }))
    const decision = decideUserCanonImport({
      current: [],
      next: [{ slug: 'AGENTS.md', body: prose(15_000) }, ...rules],
    })
    expect(decision.findings.map(({ rule }) => rule)).not.toContain('canon/size-always-on')
    expect(decision.findings).toContainEqual(
      expect.objectContaining({
        rule: 'canon/size-harness-load',
        message: expect.stringContaining('Claude Code combined always-on load'),
      }),
    )
  })
})
