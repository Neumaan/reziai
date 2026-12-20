import type { Resume } from './document'

const skills = [
  ['JavaScript', 'JS'], ['TypeScript', 'TS'], ['Node.js', 'NodeJS'], ['React', 'React.js'], ['Python'], ['Java'],
  ['C++', 'CPP'], ['C#', 'C Sharp'], ['.NET', 'dotnet'], ['SQL'], ['PostgreSQL', 'Postgres'], ['MySQL'],
  ['MongoDB'], ['Redis'], ['Docker'], ['Kubernetes', 'K8s'], ['Git'], ['GitHub Actions'], ['Linux'],
  ['REST API', 'REST APIs', 'RESTful APIs'], ['GraphQL'], ['AWS', 'Amazon Web Services'], ['Azure'], ['CI/CD'],
  ['Figma'], ['Prototyping'], ['Design systems', 'design system'], ['User research', 'UX research'],
  ['Usability testing', 'usability tests'], ['Accessibility', 'WCAG'], ['Power BI', 'PowerBI'], ['Tableau'], ['Excel'], ['Pandas'],
]

function findTerm(text: string, names: string[]) {
  return names.find((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const boundary = name.length <= 2 ? '[^\\p{L}\\p{N}_.]' : '[^\\p{L}\\p{N}_]'
    return new RegExp(`(?:^|${boundary})${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(text)
  })
}

export function detectSkills(text: string): string[] {
  return skills.flatMap(([skill, ...aliases]) => findTerm(text, [skill, ...aliases]) ? [skill] : [])
}

export function matchPosting(posting: string, resume: Resume) {
  const entries = [...resume.experience, ...resume.projects]
  const evidence = [
    ...entries.flatMap((entry) => entry.bullets.map((bullet) =>
      ({ text: bullet.text, bulletId: bullet.id }))),
    ...[...resume.skills, resume.summary, resume.basics.headline].map((text) => ({ text, bulletId: undefined })),
  ]
  const facts = entries.flatMap((entry) => entry.evidence ?? [])
  const isAffirmative = (text: string) => !/\b(?:no|without|never|not yet|lack(?:ing|s)?)\b/i.test(text)
  return skills.flatMap(([skill, ...aliases]) => {
    const names = [skill, ...aliases]
    const requested = findTerm(posting, names)
    if (!requested) return []
    const mentions = evidence.filter(({ text }) => findTerm(text, names))
    const confirmed = mentions.find(({ text }) => isAffirmative(text))
    const fact = !confirmed && facts.find(({ text }) => findTerm(text, names) && isAffirmative(text))
    return [{
      skill,
      requested,
      evidence: confirmed?.text.trim() || (fact ? fact.text.trim() : undefined),
      bulletId: confirmed?.bulletId,
      status: confirmed ? findTerm(confirmed.text, [requested]) ? 'shown' : 'alias'
        : fact ? 'fact' : mentions.length ? 'check' : 'gap',
    }]
  })
}
