#!/usr/bin/env node

'use strict'

const { execFileSync } = require('child_process')
const { createHash, createHmac } = require('crypto')
const {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} = require('fs')
const { join, resolve } = require('path')

const COMMIT_MESSAGE = 'Private contribution'
const COMMIT_ID_PREFIX = 'Id: '
const COMMIT_ID_LINE_RE = /^Id:\s*([0-9a-f]{32,64})$/i
const HMAC_HEX_LENGTH = 32
const STATE_FILE_NAME = 'private-contributions-state.json'
const STATE_VERSION = 1
const MAX_GIT_BUFFER = 50 * 1024 * 1024
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const ISO_DATE_RE =
  /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/
const SKIP_DIRS = new Set(['node_modules', '.git'])

const USAGE = `Usage:
  node generate-initial-contributions.js <gitReposDirPath> <startDate> <endDate> <author> <outRepo> [options]

Options:
  --dry-run                   Preview commits to import without modifying outRepo
  --name <name>               Override commit author/committer name in outRepo
  --email <email>             Override commit author/committer email in outRepo
  --salt-file <path>          Read HMAC salt from file for cross-machine deduplication (or set CONTRIB_SALT env var)
  --salt <secret>             HMAC salt for cross-machine deduplication (prefer CONTRIB_SALT or --salt-file)
  --preserve-time             Preserve exact commit timestamps & timezones (default: normalize to 12:00:00 UTC)
  --include-merges            Include merge commits (default: excluded)
  --exclude-remote <pattern>  Skip source repos whose remote URL contains <pattern> (repeatable)
  -h, --help                  Show this help message`

const runGit = (args, { cwd, input, allowFailure = false } = {}) => {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', args, {
        cwd,
        input,
        encoding: 'utf8',
        maxBuffer: MAX_GIT_BUFFER,
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    }
  } catch (err) {
    if (allowFailure) {
      return {
        ok: false,
        stdout: err.stdout ? err.stdout.toString() : '',
        stderr: err.stderr ? err.stderr.toString() : err.message,
        status: err.status,
      }
    }
    const details = err.stderr ? err.stderr.toString().trim() : err.message
    throw new Error(`git ${args[0]} failed in ${cwd}: ${details}`)
  }
}

const parseArgs = (argv) => {
  const positional = []
  const options = {
    dryRun: false,
    name: null,
    email: null,
    salt: null,
    saltFile: null,
    preserveTime: false,
    includeMerges: false,
    excludeRemotes: [],
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      options.help = true
    } else if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--preserve-time') {
      options.preserveTime = true
    } else if (arg === '--include-merges') {
      options.includeMerges = true
    } else if (arg === '--name') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --name')
      options.name = value
    } else if (arg === '--email') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --email')
      options.email = value
    } else if (arg === '--salt') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --salt')
      options.salt = value
    } else if (arg === '--salt-file') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --salt-file')
      options.saltFile = resolve(value)
    } else if (arg === '--exclude-remote') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --exclude-remote')
      options.excludeRemotes.push(value.toLowerCase())
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }

  if (options.help) return { help: true }

  const [gitReposDirPath, startDate, endDate, author, outRepo] = positional
  if (
    positional.length !== 5 ||
    !gitReposDirPath ||
    !startDate ||
    !endDate ||
    !author ||
    !outRepo
  ) {
    throw new Error(
      `Expected 5 positional arguments: gitReposDirPath, startDate, endDate, author, outRepo\n\n${USAGE}`
    )
  }

  return {
    help: false,
    gitReposDirPath: resolve(gitReposDirPath),
    startDate,
    endDate,
    author,
    outRepo: resolve(outRepo),
    ...options,
  }
}

const normalizeDateBound = (value, bound) => {
  if (DATE_ONLY_RE.test(value)) {
    const parsed = new Date(`${value}T00:00:00Z`)
    if (
      Number.isNaN(parsed.getTime()) ||
      !parsed.toISOString().startsWith(value)
    ) {
      throw new Error(`Invalid ${bound} date: ${value}`)
    }
    return bound === 'start' ? `${value}T00:00:00` : `${value}T23:59:59`
  }

  if (Number.isNaN(Date.parse(value))) {
    throw new Error(
      `Invalid ${bound} date "${value}". Use YYYY-MM-DD or an ISO-8601 date.`
    )
  }
  return value
}

const sanitizeIdentityField = (value, label) => {
  const trimmed = String(value || '').trim()
  if (!trimmed) {
    throw new Error(
      `Missing git ${label} for outRepo. Configure it with "git config user.${label}" or pass --${label}.`
    )
  }
  if (/[\r\n<>]/.test(trimmed)) {
    throw new Error(
      `Invalid characters in ${label}: must not contain newlines or angle brackets.`
    )
  }
  return trimmed
}

const getGitDir = (repoPath) => {
  const res = runGit(['rev-parse', '--git-dir'], { cwd: repoPath })
  return realpathSync(resolve(repoPath, res.stdout.trim()))
}

const getGitCommonDir = (repoPath) => {
  const res = runGit(['rev-parse', '--git-common-dir'], {
    cwd: repoPath,
    allowFailure: true,
  })
  if (!res.ok) return null
  return realpathSync(resolve(repoPath, res.stdout.trim()))
}

const resolveOutRepoContext = (outRepo, { name, email }) => {
  if (!existsSync(outRepo) || !statSync(outRepo).isDirectory()) {
    throw new Error(`outRepo directory does not exist: ${outRepo}`)
  }

  const isInside = runGit(['rev-parse', '--is-inside-work-tree'], {
    cwd: outRepo,
    allowFailure: true,
  })
  if (!isInside.ok || isInside.stdout.trim() !== 'true') {
    throw new Error(
      `outRepo is not a Git repository: ${outRepo}. Initialize it first with "git init".`
    )
  }

  const symRef = runGit(['symbolic-ref', 'HEAD'], {
    cwd: outRepo,
    allowFailure: true,
  })
  if (!symRef.ok) {
    throw new Error(
      `outRepo is in a detached HEAD state: ${outRepo}. Check out a branch (e.g. main) first.`
    )
  }
  const targetRef = symRef.stdout.trim()

  const headRes = runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd: outRepo,
    allowFailure: true,
  })
  const headSha = headRes.ok ? headRes.stdout.trim() : null

  const configuredName =
    name ??
    runGit(['config', 'user.name'], { cwd: outRepo, allowFailure: true }).stdout
  const configuredEmail =
    email ??
    runGit(['config', 'user.email'], {
      cwd: outRepo,
      allowFailure: true,
    }).stdout

  return {
    outRepoRealPath: realpathSync(outRepo),
    outGitDir: getGitDir(outRepo),
    outGitCommonDir: getGitCommonDir(outRepo),
    targetRef,
    headSha,
    authorName: sanitizeIdentityField(configuredName, 'name'),
    authorEmail: sanitizeIdentityField(configuredEmail, 'email'),
  }
}

const hasExcludedRemote = (repoPath, excludeRemotes) => {
  if (excludeRemotes.length === 0) return false
  const res = runGit(['remote', '-v'], { cwd: repoPath, allowFailure: true })
  if (!res.ok) return false
  const output = res.stdout.toLowerCase()
  return excludeRemotes.some((pattern) => output.includes(pattern))
}

const findGitRepos = (rootDir, { outRepoRealPath, outGitCommonDir, excludeRemotes }) => {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`gitReposDirPath directory does not exist: ${rootDir}`)
  }

  const repos = []
  const visitedDirs = new Set()

  const walk = (dir) => {
    let realDir
    try {
      realDir = realpathSync(dir)
    } catch {
      return
    }
    if (visitedDirs.has(realDir)) return
    visitedDirs.add(realDir)

    let entries
    try {
      entries = readdirSync(realDir, { withFileTypes: true })
    } catch {
      return
    }

    const hasGitMarker = entries.some(
      (entry) =>
        entry.name === '.git' &&
        (entry.isDirectory() || entry.isFile())
    )

    if (hasGitMarker) {
      if (realDir === outRepoRealPath) return
      const repoCommonDir = getGitCommonDir(realDir)
      if (repoCommonDir && outGitCommonDir && repoCommonDir === outGitCommonDir) {
        return
      }
      if (hasExcludedRemote(realDir, excludeRemotes)) return
      repos.push(realDir)
      return
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (SKIP_DIRS.has(entry.name)) continue
      walk(join(realDir, entry.name))
    }
  }

  walk(rootDir)
  repos.sort()
  return repos
}

const hashCommitSha = (sha) =>
  createHash('sha256').update(sha, 'utf8').digest('hex')

const computeHmacId = (sha, salt) =>
  createHmac('sha256', salt)
    .update(sha, 'utf8')
    .digest('hex')
    .slice(0, HMAC_HEX_LENGTH)

const resolveSalt = ({ salt, saltFile }, env = process.env) => {
  if (salt && saltFile) {
    throw new Error('Specify either --salt or --salt-file, not both.')
  }
  if (saltFile) {
    if (!existsSync(saltFile)) {
      throw new Error(`Salt file does not exist: ${saltFile}`)
    }
    const content = readFileSync(saltFile, 'utf8').trim()
    if (!content) {
      throw new Error(`Salt file is empty: ${saltFile}`)
    }
    return content
  }
  if (salt !== null) {
    const trimmed = salt.trim()
    if (!trimmed) throw new Error('Salt must not be empty.')
    return trimmed
  }
  const envSalt = env && env.CONTRIB_SALT ? env.CONTRIB_SALT.trim() : ''
  return envSalt || null
}

const formatGitTimestamp = (isoDate, preserveTime) => {
  const match = ISO_DATE_RE.exec(isoDate.trim())
  if (!match) {
    throw new Error(`Unexpected git ISO date format: ${isoDate}`)
  }

  const [, datePart, rawTz] = match
  if (!preserveTime) {
    const epoch = Math.floor(Date.parse(`${datePart}T12:00:00Z`) / 1000)
    return { epoch, tz: '+0000' }
  }

  const epoch = Math.floor(Date.parse(isoDate) / 1000)
  const tz = rawTz === 'Z' ? '+0000' : rawTz.replace(':', '')
  return { epoch, tz }
}

const collectCommits = (
  repos,
  { author, startBound, endBound, includeMerges, preserveTime, salt }
) => {
  const uniqueCommits = new Map()

  for (const repo of repos) {
    const gitArgs = ['log', '--all']
    if (!includeMerges) gitArgs.push('--no-merges')
    gitArgs.push(
      `--after=${startBound}`,
      `--until=${endBound}`,
      `--author=${author}`,
      '--format=%H%x1f%aI%x00'
    )

    const res = runGit(gitArgs, { cwd: repo, allowFailure: true })
    if (!res.ok) {
      if (!res.stderr.includes('does not have any commits yet')) {
        console.error(`Warning: skipping repo due to git log error (${repo})`)
      }
      continue
    }

    const records = res.stdout.split('\0')
    for (const record of records) {
      const trimmed = record.trim()
      if (!trimmed) continue
      const sepIndex = trimmed.indexOf('\x1f')
      if (sepIndex === -1) continue

      const sha = trimmed.slice(0, sepIndex)
      const isoDate = trimmed.slice(sepIndex + 1)
      if (!sha || !isoDate) continue

      const digest = hashCommitSha(sha)
      if (uniqueCommits.has(digest)) continue

      const { epoch, tz } = formatGitTimestamp(isoDate, preserveTime)
      const hmacId = salt ? computeHmacId(sha, salt) : null
      uniqueCommits.set(digest, { digest, hmacId, epoch, tz })
    }
  }

  return Array.from(uniqueCommits.values()).sort(
    (a, b) => a.epoch - b.epoch || a.digest.localeCompare(b.digest)
  )
}

const loadState = (stateFilePath) => {
  if (!existsSync(stateFilePath)) {
    return { version: STATE_VERSION, imported: {} }
  }

  const raw = readFileSync(stateFilePath, 'utf8')
  const parsed = JSON.parse(raw)
  if (
    !parsed ||
    parsed.version !== STATE_VERSION ||
    typeof parsed.imported !== 'object' ||
    parsed.imported === null ||
    Array.isArray(parsed.imported)
  ) {
    throw new Error(`Invalid state file format: ${stateFilePath}`)
  }

  return parsed
}

const saveStateAtomic = (stateFilePath, state) => {
  const tmpPath = `${stateFilePath}.${process.pid}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  renameSync(tmpPath, stateFilePath)
}

const inspectExistingCommits = (outRepo, headSha) => {
  const existingIds = new Set()
  const taggedCounts = new Map()
  const untaggedCounts = new Map()
  if (!headSha) return { existingIds, taggedCounts, untaggedCounts }

  const res = runGit(['log', '--format=%at%x1f%B%x00', headSha], {
    cwd: outRepo,
  })
  for (const record of res.stdout.split('\0')) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const sepIndex = trimmed.indexOf('\x1f')
    if (sepIndex === -1) continue

    const epoch = Number(trimmed.slice(0, sepIndex))
    if (!Number.isFinite(epoch)) continue

    const body = trimmed.slice(sepIndex + 1)
    const lines = body.split(/\r?\n/)
    const subject = (lines[0] || '').trim()

    let foundId = null
    for (let i = 1; i < lines.length; i++) {
      const match = COMMIT_ID_LINE_RE.exec(lines[i].trim())
      if (match) {
        foundId = match[1].toLowerCase()
        break
      }
    }

    if (foundId) {
      existingIds.add(foundId)
      taggedCounts.set(epoch, (taggedCounts.get(epoch) || 0) + 1)
    } else if (subject === COMMIT_MESSAGE) {
      untaggedCounts.set(epoch, (untaggedCounts.get(epoch) || 0) + 1)
    }
  }
  return { existingIds, taggedCounts, untaggedCounts }
}

const planImport = (
  commits,
  state,
  { existingIds, taggedCounts, untaggedCounts }
) => {
  const trackedCounts = new Map()
  for (const epoch of Object.values(state.imported)) {
    if (typeof epoch === 'number') {
      trackedCounts.set(epoch, (trackedCounts.get(epoch) || 0) + 1)
    }
  }

  // Counts untagged legacy commits already in outRepo that are not yet tracked
  // in the local state file (e.g. after cloning outRepo on a new machine).
  const untrackedUntaggedCounts = new Map()
  for (const [epoch, untaggedCount] of untaggedCounts.entries()) {
    const trackedTotal = trackedCounts.get(epoch) || 0
    const taggedTotal = taggedCounts.get(epoch) || 0
    const trackedUntagged = Math.max(0, trackedTotal - taggedTotal)
    const remaining = untaggedCount - trackedUntagged
    if (remaining > 0) untrackedUntaggedCounts.set(epoch, remaining)
  }

  const toImport = []
  const adopted = []
  let skippedTracked = 0

  for (const commit of commits) {
    if (commit.hmacId && existingIds.has(commit.hmacId)) {
      if (!Object.prototype.hasOwnProperty.call(state.imported, commit.digest)) {
        adopted.push(commit)
      } else {
        skippedTracked++
      }
      continue
    }

    if (Object.prototype.hasOwnProperty.call(state.imported, commit.digest)) {
      skippedTracked++
      continue
    }

    const remainingUntracked = untrackedUntaggedCounts.get(commit.epoch) || 0
    if (remainingUntracked > 0) {
      untrackedUntaggedCounts.set(commit.epoch, remainingUntracked - 1)
      adopted.push(commit)
      continue
    }

    toImport.push(commit)
  }

  return { toImport, adopted, skippedTracked }
}

const formatCommitMessage = (hmacId) =>
  hmacId
    ? `${COMMIT_MESSAGE}\n\n${COMMIT_ID_PREFIX}${hmacId}\n`
    : `${COMMIT_MESSAGE}\n`

const buildFastImportStream = (
  commits,
  { targetRef, headSha, authorName, authorEmail }
) => {
  const chunks = []

  for (let i = 0; i < commits.length; i++) {
    const { epoch, tz, hmacId } = commits[i]
    const message = formatCommitMessage(hmacId)
    const messageBytes = Buffer.byteLength(message, 'utf8')
    const identity = `${authorName} <${authorEmail}> ${epoch} ${tz}`
    chunks.push(`commit ${targetRef}\n`)
    chunks.push(`author ${identity}\n`)
    chunks.push(`committer ${identity}\n`)
    chunks.push(`data ${messageBytes}\n${message}`)
    if (i === 0 && headSha) {
      chunks.push(`from ${headSha}\n`)
    }
    chunks.push('\n')
  }

  chunks.push('done\n')
  return chunks.join('')
}

const syncContributions = (rawArgs, { env = process.env } = {}) => {
  const config = parseArgs(rawArgs)
  if (config.help) {
    console.log(USAGE)
    return { help: true }
  }

  const salt = resolveSalt(config, env)
  const startBound = normalizeDateBound(config.startDate, 'start')
  const endBound = normalizeDateBound(config.endDate, 'end')
  if (Date.parse(startBound) > Date.parse(endBound)) {
    throw new Error(
      `startDate (${config.startDate}) must not be after endDate (${config.endDate})`
    )
  }
  const outContext = resolveOutRepoContext(config.outRepo, config)
  const stateFilePath = join(outContext.outGitDir, STATE_FILE_NAME)

  const repos = findGitRepos(config.gitReposDirPath, {
    outRepoRealPath: outContext.outRepoRealPath,
    outGitCommonDir: outContext.outGitCommonDir,
    excludeRemotes: config.excludeRemotes,
  })

  const commits = collectCommits(repos, {
    author: config.author,
    startBound,
    endBound,
    includeMerges: config.includeMerges,
    preserveTime: config.preserveTime,
    salt,
  })

  const state = loadState(stateFilePath)
  const existingInfo = inspectExistingCommits(
    config.outRepo,
    outContext.headSha
  )
  const { toImport, adopted, skippedTracked } = planImport(
    commits,
    state,
    existingInfo
  )

  if (!config.dryRun) {
    if (toImport.length > 0) {
      const stream = buildFastImportStream(toImport, outContext)
      runGit(['fast-import', '--quiet'], { cwd: config.outRepo, input: stream })
    }

    if (toImport.length > 0 || adopted.length > 0) {
      for (const commit of adopted) {
        state.imported[commit.digest] = commit.epoch
      }
      for (const commit of toImport) {
        state.imported[commit.digest] = commit.epoch
      }
      saveStateAtomic(stateFilePath, state)
    }
  }

  return {
    help: false,
    dryRun: config.dryRun,
    reposScanned: repos.length,
    commitsFound: commits.length,
    importedCount: toImport.length,
    adoptedCount: adopted.length,
    skippedCount: skippedTracked + adopted.length,
  }
}

if (require.main === module) {
  try {
    const result = syncContributions(process.argv.slice(2))
    if (!result.help) {
      const prefix = result.dryRun ? '[dry-run] ' : ''
      console.log(
        `${prefix}Scanned ${result.reposScanned} repo(s): ` +
          `${result.commitsFound} matching commit(s), ` +
          `${result.importedCount} ${result.dryRun ? 'to import' : 'imported'}, ` +
          `${result.skippedCount} already present.`
      )
    }
  } catch (err) {
    console.error(`Error: ${err.message}`)
    process.exit(1)
  }
}

module.exports = {
  COMMIT_MESSAGE,
  STATE_FILE_NAME,
  formatGitTimestamp,
  normalizeDateBound,
  parseArgs,
  syncContributions,
}
