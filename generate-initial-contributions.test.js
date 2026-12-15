'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('child_process')
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} = require('fs')
const { tmpdir } = require('os')
const { join } = require('path')

const {
  COMMIT_MESSAGE,
  STATE_FILE_NAME,
  syncContributions,
} = require('./generate-initial-contributions')

const git = (args, cwd, env = {}) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })

const createTempWorkspace = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'private-contribs-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const initRepo = (dir, { name, email, branch = 'main' }) => {
  mkdirSync(dir, { recursive: true })
  git(['init', '-b', branch], dir)
  git(['config', 'user.name', name], dir)
  git(['config', 'user.email', email], dir)
}

const makeCommit = (repoDir, { file, content, message, date, name, email }) => {
  writeFileSync(join(repoDir, file), content, 'utf8')
  git(['add', file], repoDir)
  git(['commit', '-m', message], repoDir, {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
    ...(name ? { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name } : {}),
    ...(email ? { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } : {}),
  })
  return git(['rev-parse', 'HEAD'], repoDir).trim()
}

test('prevents command injection and zero sensitive metadata leaks into outRepo', (t) => {
  const root = createTempWorkspace(t)
  const reposDir = join(root, 'work repos with spaces')
  const secretRepo = join(reposDir, 'top-secret-client-project')
  const outRepo = join(root, 'personal-github-dummy')
  const pwnedFile = join(root, 'pwned-by-injection')

  initRepo(secretRepo, {
    name: 'John Work Doe',
    email: 'john.doe@secret-corp.internal',
  })
  git(['config', 'log.date', 'relative'], secretRepo)

  const sha1 = makeCommit(secretRepo, {
    file: 'secret-credentials-handler.js',
    content: 'const CLIENT_NAME = "Acme Corp";\n',
    message: `fix \`touch ${pwnedFile}\` $(touch ${pwnedFile}) JIRA-9999 "Acme Corp"`,
    date: '2025-03-10T23:47:12+02:00',
  })
  const sha2 = makeCommit(secretRepo, {
    file: 'payroll-algorithm.js',
    content: 'export const secret = 42;\n',
    message: 'Internal codename Project Orion vulnerability patch',
    date: '2025-03-11T04:12:55-05:00',
  })
  // Commit by a different author should be excluded
  makeCommit(secretRepo, {
    file: 'other.js',
    content: 'other\n',
    message: 'Other author commit',
    date: '2025-03-11T10:00:00+00:00',
    name: 'Jane Colleague',
    email: 'jane@secret-corp.internal',
  })

  initRepo(outRepo, {
    name: 'John Personal',
    email: 'john@personal.example',
  })
  // Add an existing README.md plus a staged sensitive file that must NOT be committed
  makeCommit(outRepo, {
    file: 'README.md',
    content: '# Private Contributions\n',
    message: 'Initial commit',
    date: '2025-01-01T00:00:00Z',
  })
  writeFileSync(join(outRepo, 'LEAK_IF_STAGED.txt'), 'TOP SECRET', 'utf8')
  git(['add', 'LEAK_IF_STAGED.txt'], outRepo)

  const res = syncContributions([
    reposDir,
    '2025-03-01',
    '2025-03-31',
    'John Work Doe',
    outRepo,
  ])

  assert.equal(res.reposScanned, 1)
  assert.equal(res.commitsFound, 2)
  assert.equal(res.importedCount, 2)
  assert.equal(res.skippedCount, 0)

  // Command injection did NOT execute
  assert.equal(existsSync(pwnedFile), false)

  // Inspect full git history + patch output of outRepo for ANY leaked metadata
  const fullHistory = git(['log', '--all', '--stat', '--format=fuller', '-p'], outRepo)
  for (const forbidden of [
    'Acme Corp',
    'JIRA-9999',
    'Project Orion',
    'top-secret-client-project',
    'secret-credentials-handler',
    'payroll-algorithm',
    'secret-corp.internal',
    'John Work Doe',
    'LEAK_IF_STAGED',
    'TOP SECRET',
    sha1,
    sha2,
    '23:47:12',
    '04:12:55',
    '+0200',
    '-0500',
  ]) {
    assert.equal(
      fullHistory.includes(forbidden),
      false,
      `outRepo history leaked forbidden string: ${forbidden}`
    )
  }

  // Verify exact mirrored commit messages, identity, and normalized noon-UTC timestamps
  const mirrored = git(
    ['log', '--format=%an|%ae|%cn|%ce|%aI|%cI|%s', 'HEAD~2..HEAD'],
    outRepo
  )
    .trim()
    .split('\n')

  assert.deepEqual(mirrored, [
    `John Personal|john@personal.example|John Personal|john@personal.example|2025-03-11T12:00:00+00:00|2025-03-11T12:00:00+00:00|${COMMIT_MESSAGE}`,
    `John Personal|john@personal.example|John Personal|john@personal.example|2025-03-10T12:00:00+00:00|2025-03-10T12:00:00+00:00|${COMMIT_MESSAGE}`,
  ])

  // Existing README.md is preserved in HEAD tree, and LEAK_IF_STAGED.txt is NOT in HEAD tree
  const filesInHead = git(['ls-tree', '--name-only', 'HEAD'], outRepo).trim()
  assert.equal(filesInHead, 'README.md')

  // State file lives inside .git/ (untracked) and contains no raw SHAs or repo names
  const statePath = join(outRepo, '.git', STATE_FILE_NAME)
  assert.equal(existsSync(statePath), true)
  const stateRaw = readFileSync(statePath, 'utf8')
  assert.equal(stateRaw.includes(sha1), false)
  assert.equal(stateRaw.includes(sha2), false)
  assert.equal(stateRaw.includes('top-secret'), false)
})

test('is strictly idempotent across re-runs, same-day commits, fresh clones, and nested outRepo', (t) => {
  const root = createTempWorkspace(t)
  const reposDir = join(root, 'repos')
  const repoA = join(reposDir, 'repo-a')
  const repoB = join(reposDir, 'repo-b')
  // Intentionally nest outRepo INSIDE reposDir to verify self-exclusion
  const outRepo = join(reposDir, 'dummy-out')

  initRepo(repoA, { name: 'Dev', email: 'dev@corp.example' })
  initRepo(repoB, { name: 'Dev', email: 'dev@corp.example' })
  initRepo(outRepo, { name: 'Dev', email: 'dev@personal.example' })

  // Two commits on the exact same day across different repos, with identical messages
  makeCommit(repoA, {
    file: 'a.txt',
    content: '1',
    message: 'fix typo',
    date: '2025-05-15T09:00:00+02:00',
  })
  makeCommit(repoB, {
    file: 'b.txt',
    content: '2',
    message: 'fix typo',
    date: '2025-05-15T16:30:00+02:00',
  })

  // Also clone repoA into reposDir to confirm duplicate clones do not double-count
  git(['clone', repoA, join(reposDir, 'repo-a-clone')], root)

  // Dry run first: makes no commits and creates no state file
  const dryRes = syncContributions([
    reposDir,
    '2025-05-01',
    '2025-05-31',
    'dev@corp.example',
    outRepo,
    '--dry-run',
  ])
  assert.equal(dryRes.dryRun, true)
  assert.equal(dryRes.commitsFound, 2)
  assert.equal(dryRes.importedCount, 2)
  assert.equal(existsSync(join(outRepo, '.git', STATE_FILE_NAME)), false)

  // Run 1: imports both commits into unborn branch cleanly
  const run1 = syncContributions([
    reposDir,
    '2025-05-01',
    '2025-05-31',
    'dev@corp.example',
    outRepo,
  ])
  assert.equal(run1.commitsFound, 2)
  assert.equal(run1.importedCount, 2)
  assert.equal(run1.skippedCount, 0)
  assert.equal(git(['rev-list', '--count', 'HEAD'], outRepo).trim(), '2')
  assert.equal(git(['status', '--porcelain'], outRepo).trim(), '')

  // Run 2: immediate re-run imports 0 commits
  const run2 = syncContributions([
    reposDir,
    '2025-05-01',
    '2025-05-31',
    'dev@corp.example',
    outRepo,
  ])
  assert.equal(run2.importedCount, 0)
  assert.equal(run2.skippedCount, 2)
  assert.equal(git(['rev-list', '--count', 'HEAD'], outRepo).trim(), '2')

  // Add a 3rd commit on the SAME day -> only 1 new commit should be added
  makeCommit(repoA, {
    file: 'a2.txt',
    content: '3',
    message: 'fix typo',
    date: '2025-05-15T18:00:00+02:00',
  })
  const run3 = syncContributions([
    reposDir,
    '2025-05-01',
    '2025-05-31',
    'dev@corp.example',
    outRepo,
  ])
  assert.equal(run3.commitsFound, 3)
  assert.equal(run3.importedCount, 1)
  assert.equal(run3.skippedCount, 2)
  assert.equal(git(['rev-list', '--count', 'HEAD'], outRepo).trim(), '3')

  // Simulate cloning outRepo on a brand-new machine (delete local state file)
  const statePath = join(outRepo, '.git', STATE_FILE_NAME)
  unlinkSync(statePath)

  const run4 = syncContributions([
    reposDir,
    '2025-05-01',
    '2025-05-31',
    'dev@corp.example',
    outRepo,
  ])
  assert.equal(run4.importedCount, 0)
  assert.equal(run4.adoptedCount, 3)
  assert.equal(run4.skippedCount, 3)
  assert.equal(git(['rev-list', '--count', 'HEAD'], outRepo).trim(), '3')
  // State file was re-hydrated automatically
  assert.equal(existsSync(statePath), true)
})

test('supports --exclude-remote, --preserve-time, and --include-merges', (t) => {
  const root = createTempWorkspace(t)
  const reposDir = join(root, 'repos')
  const gitlabRepo = join(reposDir, 'gitlab-work')
  const githubRepo = join(reposDir, 'github-personal')
  const outRepo = join(root, 'out')

  initRepo(gitlabRepo, { name: 'Dev', email: 'dev@work.example' })
  git(['remote', 'add', 'origin', 'git@gitlab.com:acme/app.git'], gitlabRepo)
  makeCommit(gitlabRepo, {
    file: 'f1.txt',
    content: '1',
    message: 'work commit',
    date: '2025-06-01T14:22:33+02:00',
  })

  // Create a merge commit in gitlabRepo
  git(['checkout', '-b', 'feature'], gitlabRepo)
  makeCommit(gitlabRepo, {
    file: 'f2.txt',
    content: '2',
    message: 'feature commit',
    date: '2025-06-02T09:15:00+02:00',
  })
  git(['checkout', 'main'], gitlabRepo)
  git(['merge', '--no-ff', 'feature', '-m', 'Merge feature'], gitlabRepo, {
    GIT_AUTHOR_DATE: '2025-06-02T10:00:00+02:00',
    GIT_COMMITTER_DATE: '2025-06-02T10:00:00+02:00',
  })

  initRepo(githubRepo, { name: 'Dev', email: 'dev@work.example' })
  git(['remote', 'add', 'origin', 'git@github.com:user/repo.git'], githubRepo)
  makeCommit(githubRepo, {
    file: 'g1.txt',
    content: '1',
    message: 'github commit',
    date: '2025-06-03T11:00:00+00:00',
  })

  initRepo(outRepo, { name: 'Dev', email: 'dev@personal.example' })

  // Exclude github.com remote & preserve exact time, default excludes merge commits
  const res1 = syncContributions([
    reposDir,
    '2025-06-01',
    '2025-06-30',
    'dev@work.example',
    outRepo,
    '--exclude-remote',
    'github.com',
    '--preserve-time',
  ])
  assert.equal(res1.reposScanned, 1)
  assert.equal(res1.importedCount, 2)

  const dates = git(['log', '--format=%aI'], outRepo).trim().split('\n')
  assert.deepEqual(dates, [
    '2025-06-02T09:15:00+02:00',
    '2025-06-01T14:22:33+02:00',
  ])

  // Re-running with --include-merges adds only the 1 merge commit
  const res2 = syncContributions([
    reposDir,
    '2025-06-01',
    '2025-06-30',
    'dev@work.example',
    outRepo,
    '--exclude-remote',
    'github.com',
    '--preserve-time',
    '--include-merges',
  ])
  assert.equal(res2.importedCount, 1)
  assert.equal(res2.skippedCount, 2)
})

test('validates dates, detached HEAD, and identity fields safely', (t) => {
  const root = createTempWorkspace(t)
  const reposDir = join(root, 'repos')
  const outRepo = join(root, 'out')
  mkdirSync(reposDir, { recursive: true })
  initRepo(outRepo, { name: 'Dev', email: 'dev@personal.example' })

  assert.throws(
    () =>
      syncContributions([reposDir, '2025-02-31', '2025-03-01', 'Dev', outRepo]),
    /Invalid start date/
  )

  assert.throws(
    () =>
      syncContributions([reposDir, '2025-04-01', '2025-03-01', 'Dev', outRepo]),
    /must not be after/
  )

  assert.throws(
    () =>
      syncContributions([
        reposDir,
        '2025-03-01',
        '2025-03-31',
        'Dev',
        outRepo,
        '--name',
        'Bad\nName',
      ]),
    /Invalid characters in name/
  )

  // Detached HEAD is rejected
  const sha = makeCommit(outRepo, {
    file: 'README.md',
    content: '# hi\n',
    message: 'init',
    date: '2025-01-01T00:00:00Z',
  })
  git(['checkout', '--detach', sha], outRepo)
  assert.throws(
    () =>
      syncContributions([reposDir, '2025-03-01', '2025-03-31', 'Dev', outRepo]),
    /detached HEAD/
  )
})

test('CONTRIB_SALT enables exact cross-machine deduplication across disjoint repos on the same day', (t) => {
  const root = createTempWorkspace(t)
  const machineARepos = join(root, 'machine-a-repos')
  const machineBRepos = join(root, 'machine-b-repos')
  const repoA = join(machineARepos, 'repo-a')
  const repoB = join(machineBRepos, 'repo-b')
  const outRepoMachineA = join(root, 'out-machine-a')
  const outRepoMachineB = join(root, 'out-machine-b')
  const salt = 'super-secret-random-salt-9f86d081884c7d659a2feaa0c55ad015'

  initRepo(repoA, { name: 'Dev', email: 'dev@work.example' })
  const shaA1 = makeCommit(repoA, {
    file: 'a1.txt',
    content: '1',
    message: 'secret work A1',
    date: '2025-07-10T09:00:00+02:00',
  })
  const shaA2 = makeCommit(repoA, {
    file: 'a2.txt',
    content: '2',
    message: 'secret work A2',
    date: '2025-07-10T11:00:00+02:00',
  })

  initRepo(repoB, { name: 'Dev', email: 'dev@work.example' })
  const shaB1 = makeCommit(repoB, {
    file: 'b1.txt',
    content: '1',
    message: 'secret work B1',
    date: '2025-07-10T14:00:00+02:00',
  })

  // Machine A mirrors repo-a with CONTRIB_SALT
  initRepo(outRepoMachineA, { name: 'Dev', email: 'dev@personal.example' })
  const resA = syncContributions(
    [machineARepos, '2025-07-01', '2025-07-31', 'dev@work.example', outRepoMachineA],
    { env: { CONTRIB_SALT: salt } }
  )
  assert.equal(resA.importedCount, 2)

  // Verify outRepo commits carry Id: trailer and leak neither salt nor raw SHAs
  const historyA = git(['log', '--format=%B'], outRepoMachineA)
  assert.match(historyA, /^Id: [0-9a-f]{32}$/m)
  assert.equal(historyA.includes(salt), false)
  assert.equal(historyA.includes(shaA1), false)
  assert.equal(historyA.includes(shaA2), false)

  // Machine B clones outRepo from Machine A (no local .git state file)
  git(['clone', outRepoMachineA, outRepoMachineB], root)
  git(['config', 'user.name', 'Dev'], outRepoMachineB)
  git(['config', 'user.email', 'dev@personal.example'], outRepoMachineB)

  // Machine B scans ONLY repo-b (different commit on the EXACT same day 2025-07-10)
  const saltFile = join(root, 'salt.txt')
  writeFileSync(saltFile, `${salt}\n`, 'utf8')
  const resB = syncContributions([
    machineBRepos,
    '2025-07-01',
    '2025-07-31',
    'dev@work.example',
    outRepoMachineB,
    '--salt-file',
    saltFile,
  ])
  // Must import repo-b's commit instead of mistaking it for repo-a's 2 commits on 2025-07-10!
  assert.equal(resB.importedCount, 1)
  assert.equal(git(['rev-list', '--count', 'HEAD'], outRepoMachineB).trim(), '3')

  // Re-running Machine B against both repo-a and repo-b imports 0 duplicates
  git(['clone', repoA, join(machineBRepos, 'repo-a-copy')], root)
  const resB2 = syncContributions(
    [machineBRepos, '2025-07-01', '2025-07-31', 'dev@work.example', outRepoMachineB],
    { env: { CONTRIB_SALT: salt } }
  )
  assert.equal(resB2.commitsFound, 3)
  assert.equal(resB2.importedCount, 0)
  assert.equal(resB2.skippedCount, 3)
  assert.equal(git(['rev-list', '--count', 'HEAD'], outRepoMachineB).trim(), '3')
  assert.equal(git(['log', '--format=%B'], outRepoMachineB).includes(shaB1), false)
})

test('works out of the box when enabling CONTRIB_SALT on top of existing untagged commits', (t) => {
  const root = createTempWorkspace(t)
  const reposDir = join(root, 'repos')
  const repo = join(reposDir, 'work')
  const outRepo = join(root, 'out')

  initRepo(repo, { name: 'Dev', email: 'dev@work.example' })
  makeCommit(repo, {
    file: '1.txt',
    content: '1',
    message: 'first',
    date: '2025-08-01T10:00:00Z',
  })

  initRepo(outRepo, { name: 'Dev', email: 'dev@personal.example' })

  // Initial sync WITHOUT salt (legacy untagged commit)
  const r1 = syncContributions(
    [reposDir, '2025-08-01', '2025-08-31', 'dev@work.example', outRepo],
    { env: {} }
  )
  assert.equal(r1.importedCount, 1)

  // Add a 2nd commit on the same day, now enable CONTRIB_SALT
  makeCommit(repo, {
    file: '2.txt',
    content: '2',
    message: 'second',
    date: '2025-08-01T15:00:00Z',
  })
  const r2 = syncContributions(
    [reposDir, '2025-08-01', '2025-08-31', 'dev@work.example', outRepo],
    { env: { CONTRIB_SALT: 'my-salt-secret' } }
  )
  assert.equal(r2.importedCount, 1)
  assert.equal(r2.skippedCount, 1)
  assert.equal(git(['rev-list', '--count', 'HEAD'], outRepo).trim(), '2')

  // Even if state file is deleted now, re-running imports 0 duplicates
  unlinkSync(join(outRepo, '.git', STATE_FILE_NAME))
  const r3 = syncContributions(
    [reposDir, '2025-08-01', '2025-08-31', 'dev@work.example', outRepo],
    { env: { CONTRIB_SALT: 'my-salt-secret' } }
  )
  assert.equal(r3.importedCount, 0)
  assert.equal(r3.skippedCount, 2)
  assert.equal(git(['rev-list', '--count', 'HEAD'], outRepo).trim(), '2')
})
