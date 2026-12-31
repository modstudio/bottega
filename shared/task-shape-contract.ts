// concern: task shape contract
/** The task shape as one JSON file another project keeps a copy of: limits, rules in words, the writing guide and pass/fail examples. Pure; every name and number is read from the shape declarations. */
import { taskDocumentContract } from './task-document-shape.ts'
import {
  REQUIRED_SECTIONS,
  REQUIREMENTS_SECTION,
  SECTIONS,
  STATUS_SECTION,
  STATUS_SECTION_MAX,
  TASK_DESCRIPTION_MAX,
  TASK_TITLE_MAX,
} from './task-shape.ts'
import { taskWritingGuide } from './task-writing-guide.ts'
import { TASK_COMMENT_MAX } from './write-shape.ts'

/** The name of the copy at the root of a project's main checkout. */
export const TASK_SHAPE_CONTRACT_FILE = 'task-shape.json'
/** Changes when a reader of the file must change: its keys or the meaning of an example input. */
const FORMAT_VERSION = 3

export type TaskShapeExample = { about: string; passes: boolean } & (
  | { kind: 'title'; input: { title: string } }
  | { kind: 'description'; input: { body: string | null; hasRequirementsDocument?: boolean } }
  | { kind: 'comment'; input: { body: string } }
  | {
      kind: 'document'
      input: {
        title?: string
        storedTitle?: string
        declaredType?: string
        body?: string
        create?: boolean
      }
    }
)

const example = <Kind extends TaskShapeExample['kind']>(
  kind: Kind,
  about: string,
  passes: boolean,
  input: Extract<TaskShapeExample, { kind: Kind }>['input'],
) => ({ kind, about, passes, input }) as TaskShapeExample

const fill = (length: number): string => 'a'.repeat(length)
/** Text of exactly `length` UTF-16 units made of a character that takes two. */
const astral = (length: number): string => '😀'.repeat(Math.floor(length / 2)) + fill(length % 2)

function titleExamples(): TaskShapeExample[] {
  const title = (about: string, passes: boolean, text: string) =>
    example('title', about, passes, { title: text })
  return [
    title('one line', true, 'Export the task shape'),
    title('at the limit', true, fill(TASK_TITLE_MAX)),
    title('just past the limit', false, fill(TASK_TITLE_MAX + 1)),
    title('surrounding space counts toward the limit', false, `${fill(TASK_TITLE_MAX)} `),
    title('at the limit in two-unit characters', true, astral(TASK_TITLE_MAX)),
    title('just past the limit in two-unit characters', false, astral(TASK_TITLE_MAX + 1)),
    title('empty', false, ''),
    title('only spaces', false, '   '),
    title('only a no-break space and an ideographic space', false, '\u00a0\u3000'),
    title('line feed', false, 'one\ntwo'),
    title('carriage return', false, 'one\rtwo'),
    title('line separator', false, 'one\u2028two'),
    title('paragraph separator', false, 'one\u2029two'),
  ]
}

const section = (name: string, text = 'Stated.'): string => `## ${name}\n\n${text}`
const joined = (...blocks: string[]): string => blocks.join('\n\n')
const describing = (names: readonly string[]): string =>
  joined(...names.map((name) => section(name)))
/** A conforming description of the required sections alone. */
const minimal = (): string => describing(REQUIRED_SECTIONS)

function sectionExamples(): TaskShapeExample[] {
  const body = (about: string, passes: boolean, text: string | null) =>
    example('description', about, passes, { body: text })
  const [first = '', second = ''] = REQUIRED_SECTIONS
  const [objective = '', ...otherSections] = SECTIONS
  return [
    body('the required sections', true, minimal()),
    body('every section in order', true, describing(SECTIONS)),
    body('absent', false, null),
    body('empty', false, ''),
    ...REQUIRED_SECTIONS.map((name) =>
      body(
        `without ${name}`,
        false,
        describing(REQUIRED_SECTIONS.filter((other) => other !== name)),
      ),
    ),
    ...REQUIRED_SECTIONS.map((name) =>
      body(
        `${name} empty`,
        false,
        joined(
          ...REQUIRED_SECTIONS.map((other) => (other === name ? `## ${other}` : section(other))),
        ),
      ),
    ),
    body(
      'a required section holding only an HTML comment',
      false,
      joined(section(first, '<!-- later -->'), section(second)),
    ),
    body(
      'a required section holding only a level-3 heading',
      true,
      joined(section(first, '### Detail'), section(second)),
    ),
    body('text before the first section', true, joined('A preamble.', minimal())),
    body('an unknown level-2 section', false, joined(minimal(), section('Notes'))),
    body('an unknown level-3 section', true, joined(minimal(), '### Notes')),
    body('a level-2 heading inside a code fence', true, joined(minimal(), '```\n## Notes\n```')),
    body('a level-2 heading inside a block quote', true, joined(minimal(), '> ## Notes')),
    body('required sections only inside a code fence', false, `\`\`\`\n${minimal()}\n\`\`\``),
    body('section names in another letter case', true, minimal().toUpperCase()),
    body(
      'headings with closing marks',
      true,
      joined(...REQUIRED_SECTIONS.map((name) => `## ${name} ##\n\nStated.`)),
    ),
    body(
      'headings underlined with hyphens',
      true,
      joined(...REQUIRED_SECTIONS.map((name) => `${name}\n---\n\nStated.`)),
    ),
    body('a repeated section', false, joined(minimal(), section(second))),
    body('sections out of order', false, describing([...otherSections, objective])),
  ]
}

function statusExamples(): TaskShapeExample[] {
  const body = (about: string, passes: boolean, text: string) =>
    example('description', about, passes, { body: text })
  const status = (length: number): string => section(STATUS_SECTION, fill(length))
  return [
    body('the status section last', true, joined(minimal(), status(10))),
    body('the status section first', true, joined(status(10), minimal())),
    body('the status section twice', false, joined(minimal(), status(10), status(10))),
    body('the status section at its limit', true, joined(minimal(), status(STATUS_SECTION_MAX))),
    body(
      'the status section at its limit with surrounding space',
      true,
      joined(status(STATUS_SECTION_MAX), '', minimal()),
    ),
    body(
      'the status section just past its limit',
      false,
      joined(minimal(), status(STATUS_SECTION_MAX + 1)),
    ),
  ]
}

function descriptionSizeExamples(): TaskShapeExample[] {
  const lead = `${minimal()}\n\n`
  const room = TASK_DESCRIPTION_MAX - lead.length
  const body = (about: string, passes: boolean, text: string) =>
    example('description', about, passes, { body: text })
  const requirements = describing(
    SECTIONS.filter((name) => REQUIRED_SECTIONS.includes(name) || name === REQUIREMENTS_SECTION),
  )
  const placed = (about: string, passes: boolean, text: string, hasDocument: boolean) =>
    example('description', about, passes, { body: text, hasRequirementsDocument: hasDocument })
  return [
    body('at the limit', true, lead + fill(room)),
    body('just past the limit', false, lead + fill(room + 1)),
    body('at the limit in two-unit characters', true, lead + astral(room)),
    body('just past the limit in two-unit characters', false, lead + astral(room + 1)),
    body('rich text serialized as JSON', false, '{"type":"doc","content":[]}'),
    placed('requirements in the description alone', true, requirements, false),
    placed('requirements in the description and a document', false, requirements, true),
    placed('requirements in a document alone', true, minimal(), true),
  ]
}

function commentExamples(): TaskShapeExample[] {
  const comment = (about: string, passes: boolean, body: string) =>
    example('comment', about, passes, { body })
  return [
    comment('one event', true, 'Opened the pull request.'),
    comment('at the limit', true, fill(TASK_COMMENT_MAX)),
    comment('just past the limit', false, fill(TASK_COMMENT_MAX + 1)),
    comment('just past the limit in two-unit characters', false, astral(TASK_COMMENT_MAX + 1)),
  ]
}

type DocumentInput = Extract<TaskShapeExample, { kind: 'document' }>['input']
const document = (about: string, passes: boolean, input: DocumentInput) =>
  example('document', about, passes, input)

function documentTypeExamples(): TaskShapeExample[] {
  const { types, untypedMax, checkedTypeArguments } = taskDocumentContract()
  const [checked = '', other = ''] = checkedTypeArguments
  const otherTitle = types.find((type) => type.type === other)?.title ?? ''
  return [
    ...types
      .filter((type) => !type.filerOnly)
      .flatMap(({ title, max }) => [
        document(`${title} at its limit`, true, { title, body: fill(max) }),
        document(`${title} just past its limit`, false, { title, body: fill(max + 1) }),
      ]),
    ...types
      .filter((type) => type.filerOnly)
      .map(({ title }) =>
        document(`${title}, which only an automated filer writes`, false, { title, body: 'Text.' }),
      ),
    document('an update of a body alone, at the untyped limit', true, {
      body: fill(untypedMax),
    }),
    document('an update of a body alone, just past the untyped limit', false, {
      body: fill(untypedMax + 1),
    }),
    document('a create that names no type', false, { body: 'Text.', create: true }),
    document('a title that names no type', false, { title: 'Notes', body: 'Text.' }),
    document('an empty title', false, { title: '', body: 'Text.' }),
    ...types
      .slice(0, 1)
      .flatMap(({ type, title }) => [
        document('a type name in lower case', true, { title: type }),
        document('a title led by its task key', true, { title: `AB-12 ${title}` }),
        document('a title with other words', false, { title: `${title} draft` }),
      ]),
    document('a type argument that agrees', true, { title: otherTitle, declaredType: other }),
    document('a type argument that disagrees', false, {
      title: otherTitle,
      declaredType: checked,
    }),
    document('a type argument of another vocabulary', true, {
      title: otherTitle,
      declaredType: 'general',
    }),
    document('rich text serialized as JSON', false, {
      title: otherTitle,
      body: '{"type":"doc","content":[]}',
    }),
  ]
}

function documentSectionExamples(): TaskShapeExample[] {
  const { types, forbiddenSections, planType, planOnlySection, untypedMax, exemptTitle } =
    taskDocumentContract()
  const plan = types.find((type) => type.type === planType)?.title ?? ''
  const other = types.find((type) => type.type !== planType && !type.trackerOnly)?.title ?? ''
  return [
    document('suggested and free sections', true, { title: other, body: section('Evidence') }),
    ...forbiddenSections.map((name) =>
      document(`${other} holding ${name}`, false, { title: other, body: section(name) }),
    ),
    document('a forbidden section in another letter case', false, {
      title: other,
      body: section(planOnlySection.toUpperCase()),
    }),
    document('a forbidden name as a level-3 heading', true, {
      title: other,
      body: `### ${planOnlySection}`,
    }),
    document(`a ${plan} holding ${planOnlySection}`, true, {
      title: plan,
      body: section(planOnlySection),
    }),
    document(`an update of a body alone holding ${planOnlySection}`, true, {
      body: section(planOnlySection),
    }),
    document('the exempt document, over the untyped limit and with a forbidden section', true, {
      title: exemptTitle,
      body: `${section(planOnlySection)}\n\n${fill(untypedMax)}`,
    }),
  ]
}

/** Updates of a body alone, judged by the title the stored document has. */
function storedTitleExamples(): TaskShapeExample[] {
  const { types, planType, planOnlySection } = taskDocumentContract()
  const plan = types.find((type) => type.type === planType)
  const other = types.find((type) => type.type === 'research')
  if (!plan || !other) return []
  const stored = (about: string, passes: boolean, storedTitle: string, body: string) =>
    document(`an update of a body alone to a stored ${about}`, passes, { storedTitle, body })
  return [
    stored(`${other.title}, just past its limit`, false, other.title, fill(other.max + 1)),
    stored(
      `${other.title}, holding ${planOnlySection}`,
      false,
      other.title,
      section(planOnlySection),
    ),
    stored(`${plan.title}, holding ${planOnlySection}`, true, plan.title, section(planOnlySection)),
    stored(`${plan.title}, at its limit`, true, plan.title, fill(plan.max)),
  ]
}

const quoted = (names: readonly string[]): string => names.map((name) => `'${name}'`).join(', ')

const GENERAL_RULES = [
  'Lengths are counted in UTF-16 code units, so a character outside the Basic Multilingual Plane counts as two. Text exactly at a limit passes.',
  'Only the fields a write sends are judged. A create writes the title and the description, so an absent one is judged as empty.',
  'Blank and trimmed mean what JavaScript String.prototype.trim removes: Unicode white space and line terminators.',
  'A level-2 section is a top-level CommonMark heading of depth 2: ATX (##) or underlined with hyphens. Headings inside code blocks, block quotes, lists or HTML do not count. A section runs to the next level-2 heading.',
  "A heading's name is its first source line without the leading '##', the closing '#' marks and surrounding space. Names match whatever their letter case.",
  'A description or document body that is rich text serialized as JSON (an object whose "type" is "doc") is refused, because its sections cannot be read.',
  `A description is judged with \`hasRequirementsDocument\` when the task has a ${REQUIREMENTS_SECTION} document; an example without it has none.`,
]

function titleRules(): string[] {
  return [
    'A title is not blank.',
    'A title is one line: no CR, LF, U+2028 or U+2029.',
    `A title is at most ${TASK_TITLE_MAX} characters, surrounding space included.`,
  ]
}

function descriptionRules(): string[] {
  return [
    `A description is at most ${TASK_DESCRIPTION_MAX} characters.`,
    `It has each of these level-2 sections, and none of them is empty: ${quoted(REQUIRED_SECTIONS)}. A section is empty when nothing but HTML stands between its heading and the next level-2 heading.`,
    `Its level-2 sections are only these, each at most once and in this order, besides the status section: ${quoted(SECTIONS)}. Text before the first section is allowed.`,
    `'${STATUS_SECTION}' may appear once, anywhere; its trimmed text is at most ${STATUS_SECTION_MAX} characters.`,
    `When the task has a ${REQUIREMENTS_SECTION} document, the description has no '${REQUIREMENTS_SECTION}' section.`,
  ]
}

function documentRules(): string[] {
  const contract = taskDocumentContract()
  return [
    'These rules describe a write into a tracker. An example without a title is an update that sends only the body, unless it is marked `create`: a create names its type.',
    "A document's type is named by its title, or by the type the tool's own document kind stands for, when the write sets either. It is one of `types`, matched against `type` whatever its letter case, after removing a leading match of `titleKeyPrefixPattern`. Any other title is refused.",
    "A tool's own type argument listed in `checkedTypeArguments` must equal the type named; any other value is ignored.",
    'A type marked `trackerOnly` is written only into a task held in another tracker than the one that declares this shape.',
    "A type marked `filerOnly` is written only by an automated filer, never through an agent's tracker tool: a tool write that names it is refused like any other title. The filer holds its own body to the type's `max`, and `untypedMax` does not count it.",
    "A body is at most its type's `max`. A validator that reads the stored document judges a body by the type of the stored title, an example's `storedTitle`, when the write names none. Only a write with neither is judged as untyped: its body is at most `untypedMax`.",
    `A body has no level-2 section named in \`forbiddenSections\`; a body of type \`planType\`, and an untyped one, may hold '${contract.planOnlySection}'.`,
    `The document titled '${contract.exemptTitle}' (surrounding space ignored) is not judged.`,
  ]
}

function taskShapeContract() {
  return {
    formatVersion: FORMAT_VERSION,
    rules: GENERAL_RULES,
    title: { max: TASK_TITLE_MAX, rules: titleRules() },
    description: {
      max: TASK_DESCRIPTION_MAX,
      sections: [...SECTIONS],
      requiredSections: [...REQUIRED_SECTIONS],
      statusSection: { name: STATUS_SECTION, max: STATUS_SECTION_MAX },
      rules: descriptionRules(),
    },
    comment: {
      max: TASK_COMMENT_MAX,
      rules: [`A task comment is at most ${TASK_COMMENT_MAX} characters.`],
    },
    document: { ...taskDocumentContract(), rules: documentRules() },
    writingGuide: taskWritingGuide(),
    examples: [
      ...titleExamples(),
      ...sectionExamples(),
      ...statusExamples(),
      ...descriptionSizeExamples(),
      ...commentExamples(),
      ...documentTypeExamples(),
      ...documentSectionExamples(),
      ...storedTitleExamples(),
    ],
  }
}

/** The file's exact text. */
export function taskShapeContractText(): string {
  return `${JSON.stringify(taskShapeContract(), null, 2)}\n`
}
