/**
 * Curated skill taxonomy with deterministic alias resolution.
 *
 * Design (REZI-ARCHITECTURE "Skills datasets"):
 * - The seed is a curated alias layer with regression fixtures. O*NET
 *   Software Skills and ESCO imports are later offline imports that pin
 *   source id, version, locale and attribution (see research notes).
 * - Match normalized phrases with token boundaries; prefer the longest
 *   matching phrase; resolve verified aliases to one skill id.
 * - Preserve terms such as `C++`, `C#`, `.NET`. Keep ambiguous tokens such as
 *   `R` and `Go` context-sensitive (they only count with a qualifying
 *   context token nearby, e.g. "Go developer", "R (programming)").
 * - Every entry carries its source so nothing in the shipped list is
 *   unattributable.
 */

import { normalizeKey } from './unicode.ts'

export type SkillEntry = {
  readonly id: string
  /** Canonical display name. */
  readonly name: string
  /** All surface forms (including the canonical name) that resolve to the id. */
  readonly aliases: readonly string[]
  readonly category: 'programming-language' | 'framework' | 'database' | 'cloud' | 'devops' | 'data' | 'design' | 'product' | 'marketing' | 'analytics' | 'soft-skill' | 'domain'
  /** Where this entry comes from; 'curated' entries are this repository's own work. */
  readonly sources: readonly string[]
  /**
   * Surface forms that require a context token (word) within the same
   * evidence text to count as a mention (e.g. bare `R`, `Go`).
   */
  readonly contextRequired?: readonly string[]
}

export type TaxonomyHit = {
  readonly skillId: string
  /** The surface form actually found. */
  readonly surface: string
  readonly normalized: string
  /** True when the surface form required context (ambiguous token). */
  readonly contextMatch: boolean
}

const entry = (
  id: string,
  name: string,
  aliases: string[],
  category: SkillEntry['category'],
  contextRequired: string[] = [],
): SkillEntry => ({ id, name, aliases: [name, ...aliases], category, sources: ['curated-seed.1'], contextRequired })

/**
 * Curated seed taxonomy. Skills are chosen to cover the six proposed
 * evaluation job families (see fixtures/README.md). Every alias rule here is
 * covered by regression fixtures in tests/taxonomy.test.ts.
 */
export const SKILL_ENTRIES: readonly SkillEntry[] = [
  entry('javascript', 'JavaScript', ['JS', 'ECMAScript'], 'programming-language'),
  entry('typescript', 'TypeScript', ['TS'], 'programming-language'),
  entry('python', 'Python', [], 'programming-language'),
  entry('java', 'Java', [], 'programming-language'),
  entry('c-sharp', 'C#', ['C Sharp', 'CSharp'], 'programming-language'),
  entry('c-plusplus', 'C++', ['CPP'], 'programming-language'),
  entry('dotnet', '.NET', ['dotnet', 'ASP.NET'], 'framework'),
  entry('go', 'Go', ['Golang'], 'programming-language', ['Go']),
  entry('rust', 'Rust', [], 'programming-language'),
  entry('ruby', 'Ruby', [], 'programming-language'),
  entry('php', 'PHP', [], 'programming-language'),
  entry('swift', 'Swift', [], 'programming-language'),
  entry('kotlin', 'Kotlin', [], 'programming-language'),
  entry('scala', 'Scala', [], 'programming-language'),
  entry('sql', 'SQL', [], 'programming-language'),
  entry('r-language', 'R', ['R language'], 'programming-language', ['R']),
  entry('react', 'React', ['React.js', 'ReactJS'], 'framework'),
  entry('vue', 'Vue.js', ['Vue', 'VueJS'], 'framework'),
  entry('angular', 'Angular', ['AngularJS'], 'framework'),
  entry('nodejs', 'Node.js', ['Node', 'NodeJS'], 'framework'),
  entry('express', 'Express', ['Express.js', 'ExpressJS'], 'framework'),
  entry('nextjs', 'Next.js', ['Nextjs', 'NextJS'], 'framework'),
  entry('django', 'Django', [], 'framework'),
  entry('flask', 'Flask', [], 'framework'),
  entry('rails', 'Ruby on Rails', ['Rails'], 'framework'),
  entry('spring', 'Spring', ['Spring Boot'], 'framework'),
  entry('graphql', 'GraphQL', [], 'framework'),
  entry('rest-apis', 'REST APIs', ['REST API', 'RESTful APIs', 'RESTful API'], 'framework'),
  entry('html', 'HTML', ['HTML5'], 'framework'),
  entry('css', 'CSS', ['CSS3'], 'framework'),
  entry('postgresql', 'PostgreSQL', ['Postgres'], 'database'),
  entry('mysql', 'MySQL', [], 'database'),
  entry('mongodb', 'MongoDB', ['Mongo'], 'database'),
  entry('redis', 'Redis', [], 'database'),
  entry('sql-server', 'SQL Server', ['Microsoft SQL Server', 'MSSQL'], 'database'),
  entry('oracle-db', 'Oracle Database', ['Oracle'], 'database'),
  entry('elasticsearch', 'Elasticsearch', ['Elastic'], 'database'),
  entry('aws', 'AWS', ['Amazon Web Services'], 'cloud'),
  entry('azure', 'Azure', ['Microsoft Azure'], 'cloud'),
  entry('gcp', 'Google Cloud', ['GCP', 'Google Cloud Platform'], 'cloud'),
  entry('docker', 'Docker', [], 'devops'),
  entry('kubernetes', 'Kubernetes', ['K8s'], 'devops'),
  entry('terraform', 'Terraform', [], 'devops'),
  entry('ci-cd', 'CI/CD', ['CI CD', 'continuous integration', 'continuous delivery'], 'devops'),
  entry('github-actions', 'GitHub Actions', [], 'devops'),
  entry('git', 'Git', [], 'devops'),
  entry('linux', 'Linux', [], 'devops'),
  entry('jenkins', 'Jenkins', [], 'devops'),
  entry('pandas', 'pandas', [], 'data'),
  entry('numpy', 'NumPy', [], 'data'),
  entry('tensorflow', 'TensorFlow', [], 'data'),
  entry('pytorch', 'PyTorch', [], 'data'),
  entry('scikit-learn', 'scikit-learn', ['sklearn'], 'data'),
  entry('spark', 'Apache Spark', ['Spark'], 'data'),
  entry('tableau', 'Tableau', [], 'analytics'),
  entry('power-bi', 'Power BI', ['PowerBI', 'Microsoft Power BI'], 'analytics'),
  entry('excel', 'Excel', ['Microsoft Excel'], 'analytics'),
  entry('looker', 'Looker', [], 'analytics'),
  entry('airflow', 'Apache Airflow', ['Airflow'], 'data'),
  entry('figma', 'Figma', [], 'design'),
  entry('sketch', 'Sketch', [], 'design'),
  entry('adobe-xd', 'Adobe XD', ['XD'], 'design'),
  entry('in-design', 'InDesign', ['Adobe InDesign'], 'design'),
  entry('photoshop', 'Photoshop', ['Adobe Photoshop'], 'design'),
  entry('prototyping', 'Prototyping', ['prototype', 'prototypes'], 'design'),
  entry('wireframing', 'Wireframing', ['wireframes', 'wireframe'], 'design'),
  entry('design-systems', 'Design systems', ['design system'], 'design'),
  entry('usability-testing', 'Usability testing', ['usability tests', 'user testing'], 'design'),
  entry('accessibility', 'Accessibility', ['WCAG', 'a11y', 'ADA compliance'], 'design'),
  entry('user-research', 'User research', ['UX research', 'UX studies'], 'design'),
  entry('information-architecture', 'Information architecture', ['IA'], 'design'),
  entry('interaction-design', 'Interaction design', ['IxD'], 'design'),
  entry('seo', 'SEO', ['search engine optimization'], 'marketing'),
  entry('sem', 'SEM', ['search engine marketing', 'paid search'], 'marketing'),
  entry('google-analytics', 'Google Analytics', ['GA4'], 'marketing'),
  entry('content-marketing', 'Content marketing', [], 'marketing'),
  entry('email-marketing', 'Email marketing', [], 'marketing'),
  entry('marketing-automation', 'Marketing automation', ['HubSpot', 'Marketo'], 'marketing'),
  entry('copywriting', 'Copywriting', ['copy'], 'marketing'),
  entry('crm', 'CRM', ['Salesforce', 'HubSpot CRM'], 'domain'),
  entry('project-management', 'Project management', ['PMP'], 'product'),
  entry('agile', 'Agile', ['Scrum', 'Kanban', 'sprint planning'], 'product'),
  entry('product-management', 'Product management', ['product roadmap', 'roadmapping'], 'product'),
  entry('stakeholder-management', 'Stakeholder management', ['stakeholder communication'], 'soft-skill'),
  entry('leadership', 'Leadership', ['team leadership', 'mentoring', 'mentorship'], 'soft-skill'),
  entry('communication', 'Communication', ['written communication', 'verbal communication'], 'soft-skill'),
  entry('problem-solving', 'Problem solving', [], 'soft-skill'),
  entry('statistics', 'Statistics', ['statistical analysis'], 'data'),
  entry('machine-learning', 'Machine learning', ['ML'], 'data'),
  entry('deep-learning', 'Deep learning', [], 'data'),
  entry('nlp', 'Natural language processing', ['NLP'], 'data'),
  entry('data-visualization', 'Data visualization', ['dataviz'], 'analytics'),
  entry('etl', 'ETL', ['data pipelines', 'data pipeline'], 'data'),
  entry('financial-reporting', 'Financial reporting', [], 'domain'),
  entry('accounting', 'Accounting', ['bookkeeping'], 'domain'),
  entry('patient-care', 'Patient care', [], 'domain'),
  entry('clinical-documentation', 'Clinical documentation', [], 'domain'),
  entry('hipaa', 'HIPAA', [], 'domain'),
  entry('sales-forecasting', 'Sales forecasting', ['pipeline forecasting'], 'analytics'),
]

/** Fast lookup: normalized alias -> entry (longest aliases first). */
const ALIAS_INDEX: ReadonlyMap<string, SkillEntry> = (() => {
  const map = new Map<string, SkillEntry>()
  for (const skill of SKILL_ENTRIES) {
    for (const alias of skill.aliases) {
      // Ambiguous surface forms (e.g. bare "Go", "R") only match with context.
      if ((skill.contextRequired ?? []).includes(alias)) continue
      const key = normalizeKey(alias)
      if (!map.has(key)) map.set(key, skill)
    }
  }
  return map
})()

/** Aliases whose bare surface form is ambiguous and needs context. */
const CONTEXT_ALIASES: ReadonlyMap<string, SkillEntry> = (() => {
  const map = new Map<string, SkillEntry>()
  for (const skill of SKILL_ENTRIES) {
    for (const alias of skill.contextRequired ?? []) {
      map.set(normalizeKey(alias), skill)
    }
  }
  return map
})()

/** Tokens that count as qualifying context for ambiguous surface forms. */
const CONTEXT_HINTS = new Set([
  'developer', 'development', 'engineering', 'engineer', 'programming', 'programmer', 'language',
  'proficient', 'experience', 'experienced', 'built', 'build', 'using', 'with', 'framework',
  'library', 'stack', 'code', 'coding', 'software', 'scripting', 'analysis', 'analytics',
  'statistics', 'modeling', 'models', 'visualize', 'visualizing',
])

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Find every taxonomy hit in `text`, deterministic and order-stable.
 * Matching rules:
 * - Word-boundary regex over the NFKC-normalized text with boundaries that
 *   keep `C++`, `C#` and `.NET` intact (symbol characters are boundaries).
 * - Longest surface form wins when aliases overlap.
 * - Context-required aliases (e.g. `R`, `Go`) only match with a context hint
 *   token in the same text.
 */
export function findSkillMentions(text: string): TaxonomyHit[] {
  const normalized = normalizeKey(text)
  if (!normalized) return []
  const hits: TaxonomyHit[] = []
  const claimed: Array<{ start: number; end: number }> = []
  const aliasesByLength = [...ALIAS_INDEX.keys()].sort((left, right) => right.length - left.length)
  for (const alias of aliasesByLength) {
    const skill = ALIAS_INDEX.get(alias)
    if (!skill) continue
    const escaped = escapeRegExp(alias)
    // Symbol-bearing aliases (c++, c#, .net) need exact boundaries; plain word
    // aliases get word boundaries. Hyphens/spaces unify via normalizeKey.
    const pattern = /[/&+]/.test(alias)
      ? new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'gu')
      : new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'gu')
    for (const match of normalized.matchAll(pattern)) {
      const start = match.index ?? 0
      const end = start + match[0].length
      const overlaps = claimed.some((range) => start < range.end && end > range.start)
      if (overlaps) continue
      claimed.push({ start, end })
      hits.push({ skillId: skill.id, surface: match[0], normalized: alias, contextMatch: false })
    }
  }
  for (const [alias, skill] of CONTEXT_ALIASES) {
    const escaped = escapeRegExp(alias)
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'gu')
    for (const match of normalized.matchAll(pattern)) {
      const start = match.index ?? 0
      const end = start + match[0].length
      if (claimed.some((range) => start < range.end && end > range.start)) continue
      // Ambiguous alias: require a context hint within the surrounding text.
      const before = normalized.slice(Math.max(0, start - 40), start)
      const after = normalized.slice(end, end + 40)
      const contextWindow = `${before} ${after}`
      if (!CONTEXT_HINTS.has(contextWindow.trim())) {
        const hasHint = contextWindow.split(/[^a-z0-9]+/).some((token) => CONTEXT_HINTS.has(token))
        if (!hasHint) continue
      }
      claimed.push({ start, end })
      hits.push({ skillId: skill.id, surface: match[0], normalized: alias, contextMatch: true })
    }
  }
  return hits.sort((left, right) => left.normalized.localeCompare(right.normalized, 'en'))
}

/** Resolve a single phrase to a skill id (posting-side requirement linking). */
export function resolveSkill(phrase: string): SkillEntry | undefined {
  return ALIAS_INDEX.get(normalizeKey(phrase))
}

export function skillById(id: string): SkillEntry | undefined {
  return SKILL_ENTRIES.find((skill) => skill.id === id)
}

/** Normalized-phrase exemption checker used by language detection. */
export function isTechnicalTerm(normalized: string): boolean {
  return ALIAS_INDEX.has(normalized) || CONTEXT_ALIASES.has(normalized)
}
