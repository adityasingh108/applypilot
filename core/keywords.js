// ApplyPilot — core/keywords.js
// Skill taxonomy used by the JD analyzer, tailor engine and ATS scorer.
// Pure logic module: no chrome.* APIs, no DOM access. Importable in Node.
//
// SKILL_TAXONOMY: { categoryName: [skill, ...] } — canonical names only.
// ALIASES: { alias: canonical } — looked up case-insensitively.
// isKnownSkill(s): true when `s` is a known canonical skill or alias,
// matched case-insensitively on the exact string ("js" → JavaScript).

export const SKILL_TAXONOMY = {
  languages: [
    'JavaScript', 'TypeScript', 'Python', 'Java', 'C#', 'C++', 'C', 'Go',
    'Rust', 'Ruby', 'PHP', 'Kotlin', 'Swift', 'Scala', 'R', 'MATLAB',
    'SQL', 'HTML', 'CSS', 'Bash', 'Dart', 'Elixir', 'Perl'
  ],
  frontend: [
    'React', 'Vue.js', 'Angular', 'Svelte', 'Next.js', 'Nuxt.js', 'Redux',
    'jQuery', 'Bootstrap', 'Tailwind CSS', 'Sass', 'Webpack', 'Vite',
    'Storybook', 'Web Components', 'Accessibility (a11y)', 'PWA'
  ],
  backend: [
    'Node.js', 'Express.js', 'Django', 'Flask', 'FastAPI', 'Spring Boot',
    'ASP.NET Core', 'Ruby on Rails', 'GraphQL', 'REST APIs', 'gRPC',
    'Microservices', 'WebSockets', 'NestJS', 'Laravel', 'Kafka', 'RabbitMQ'
  ],
  databases: [
    'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Elasticsearch', 'SQLite',
    'Oracle Database', 'Microsoft SQL Server', 'DynamoDB', 'Cassandra',
    'Snowflake', 'BigQuery', 'Firebase', 'Prisma', 'Data Modeling',
    'Query Optimization'
  ],
  cloudAndDevops: [
    'AWS', 'Azure', 'Google Cloud Platform', 'Docker', 'Kubernetes',
    'Terraform', 'Jenkins', 'GitLab CI/CD', 'GitHub Actions', 'CircleCI',
    'Ansible', 'Prometheus', 'Grafana', 'Datadog', 'Nginx', 'Linux',
    'Serverless', 'Lambda Functions', 'Helm'
  ],
  dataAndMl: [
    'Machine Learning', 'Deep Learning', 'TensorFlow', 'PyTorch', 'scikit-learn',
    'Pandas', 'NumPy', 'Spark', 'Hadoop', 'Airflow', 'dbt', 'ETL Pipelines',
    'Data Visualization', 'Tableau', 'Power BI', 'NLP', 'Computer Vision',
    'MLOps', 'Statistical Analysis', 'A/B Testing'
  ],
  testing: [
    'Jest', 'Mocha', 'Chai', 'Cypress', 'Playwright', 'Selenium',
    'Puppeteer', 'Vitest', 'JUnit', 'pytest', 'TestNG', 'Postman',
    'Load Testing', 'Unit Testing', 'Integration Testing', 'TDD', 'Karma'
  ],
  mobile: [
    'React Native', 'Flutter', 'Android Development', 'iOS Development',
    'SwiftUI', 'Ionic', 'Xamarin', 'Mobile-First Design', 'App Store Deployment',
    'Expo'
  ],
  design: [
    'Figma', 'Sketch', 'Adobe XD', 'UI Design', 'UX Research', 'Wireframing',
    'Prototyping', 'Design Systems', 'Usability Testing', 'Interaction Design',
    'Adobe Photoshop', 'Adobe Illustrator', 'Responsive Design'
  ],
  product: [
    'Product Roadmapping', 'Agile', 'Scrum', 'Kanban', 'Jira', 'User Stories',
    'Stakeholder Management', 'Product Analytics', 'Market Research',
    'Go-to-Market Strategy', 'OKRs', 'Backlog Prioritization'
  ],
  softSkills: [
    'Communication', 'Teamwork', 'Problem Solving', 'Leadership', 'Mentoring',
    'Collaboration', 'Time Management', 'Adaptability', 'Critical Thinking',
    'Presentation Skills', 'Cross-Functional Collaboration', 'Ownership',
    'Negotiation', 'Conflict Resolution'
  ],
  tools: [
    'Git', 'GitHub', 'GitLab', 'Bitbucket', 'VS Code', 'IntelliJ IDEA',
    'Eclipse', 'Confluence', 'Slack', 'Notion', 'Excel', 'Google Workspace',
    'Vim', 'LaTeX'
  ],
  security: [
    'OAuth', 'JWT', 'HTTPS/TLS', 'Penetration Testing', 'OWASP Top 10',
    'Security Audits', 'Encryption', 'Identity and Access Management',
    'SAST/DAST', 'Threat Modeling', 'Zero Trust', 'Secrets Management'
  ],
  marketing: [
    'SEO', 'SEM', 'Google Analytics', 'Content Marketing', 'Email Marketing',
    'Social Media Marketing', 'Copywriting', 'Google Ads', 'Meta Ads',
    'Marketing Automation', 'Brand Strategy', 'CRM', 'HubSpot'
  ]
};

// alias (lowercase) -> canonical taxonomy entry
export const ALIASES = {
  js: 'JavaScript',
  ts: 'TypeScript',
  py: 'Python',
  golang: 'Go',
  csharp: 'C#',
  'c++': 'C++',
  reactjs: 'React',
  'react.js': 'React',
  react: 'React',
  vue: 'Vue.js',
  vuejs: 'Vue.js',
  angularjs: 'Angular',
  nextjs: 'Next.js',
  node: 'Node.js',
  nodejs: 'Node.js',
  express: 'Express.js',
  expressjs: 'Express.js',
  postgres: 'PostgreSQL',
  psql: 'PostgreSQL',
  mysql: 'MySQL',
  mongo: 'MongoDB',
  mongodb: 'MongoDB',
  k8s: 'Kubernetes',
  kubernetes: 'Kubernetes',
  gcp: 'Google Cloud Platform',
  aws: 'AWS',
  amazon_web_services: 'AWS',
  ml: 'Machine Learning',
  ai: 'Machine Learning',
  dl: 'Deep Learning',
  sklearn: 'scikit-learn',
  tensorflow: 'TensorFlow',
  tf: 'TensorFlow',
  cicd: 'GitHub Actions',
  ci_cd: 'GitHub Actions',
  rest: 'REST APIs',
  restful: 'REST APIs',
  graphql: 'GraphQL',
  a11y: 'Accessibility (a11y)',
  tdd: 'TDD',
  iac: 'Terraform',
  sast: 'SAST/DAST',
  iam: 'Identity and Access Management'
};

// Precomputed lookup: lowercase canonical / lowercase alias -> canonical.
const CANONICAL_BY_LOWER = new Map();
for (const skills of Object.values(SKILL_TAXONOMY)) {
  for (const skill of skills) CANONICAL_BY_LOWER.set(skill.toLowerCase(), skill);
}
const ALIAS_BY_LOWER = new Map(
  Object.entries(ALIASES).map(([alias, canonical]) => [alias.toLowerCase(), canonical])
);

/**
 * Resolve a raw string to a canonical skill name, or null.
 * Exact, case-insensitive match on canonical names and aliases only.
 */
export function resolveSkill(s) {
  if (typeof s !== 'string') return null;
  const key = s.trim().toLowerCase();
  if (!key) return null;
  return CANONICAL_BY_LOWER.get(key) || ALIAS_BY_LOWER.get(key) || null;
}

/**
 * True when `s` names a known skill (canonical or alias), case-insensitively.
 * "js" -> true (alias of JavaScript), "JS" -> true, "java script" -> false.
 */
export function isKnownSkill(s) {
  return resolveSkill(s) !== null;
}
