const fs = require('fs');
const os = require('os');
const path = require('path');
const { redact, safeId, retryWithBackoff, createPrivateTempDir, removePrivateTempDir } = require('../src/utils');
const { Scout, Triage } = require('../src/agents');
const { Fixer, Verifier, Reporter, tirionFailureCategory } = require('../src/workflow');
const { readConfig, currentRunId } = require('../src/index');
const { runOmegaWorkflow, superviseTirion } = require('../src/omega');

describe('Night Shift Crew', () => {
  test('redacts authorization headers and common credentials', () => {
    const redacted = redact('Authorization: Bearer abcdefghijklmnop token=mysecretkey sqp_abcdefghijk');
    expect(redacted).not.toContain('abcdefghijklmnop');
    expect(redacted).not.toContain('mysecretkey');
    expect(redacted).not.toContain('sqp_abcdefghijk');
    expect(redacted).toContain('REDACTED');
  });

  test('safeId is stable and filesystem-safe', () => {
    expect(safeId('PROJECT:Issue 1')).toBe(safeId('PROJECT:Issue 1'));
    expect(safeId('PROJECT:Issue 1')).toMatch(/^[a-z0-9-]+$/);
  });

  test('subprocess temp directories are private and removed after use', () => {
    const directory = createPrivateTempDir();
    try {
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    } finally {
      removePrivateTempDir(directory);
    }
    expect(fs.existsSync(directory)).toBe(false);
  });

  test('Triage skips design work and caps at eight', () => {
    const triage = new Triage();
    const issues = [
      ...Array.from({ length: 9 }, (_, index) => ({ key: `i${index}`, message: `small code smell ${index}` })),
      { key: 'design', message: 'Needs architecture redesign' },
      { key: 'lockfile', message: 'Dependency versions are not predictable if the lock file is missing.' },
      { key: 'empty', message: '' }
    ];
    const selected = triage.selectIssues(issues);
    expect(selected).toHaveLength(8);
    expect(selected.some(issue => issue.key === 'design')).toBe(false);
    expect(triage.skippedIssues).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: expect.stringContaining('human review') }),
      expect.objectContaining({ issue: expect.objectContaining({ key: 'lockfile' }), reason: expect.stringContaining('repository-specific context') }),
      expect.objectContaining({ reason: expect.stringContaining('per-run limit') })
    ]));
    expect(() => new Triage(9)).toThrow('from 1 to 8');
    expect(new Triage(1).selectIssues(issues)).toHaveLength(1);
  });

  test('Triage defers risky dependency, bidi, and context-sensitive findings', () => {
    const triage = new Triage(1);
    const selected = triage.selectIssues([
      { key: 'bidi', message: 'This line contains a bidirectional character.' },
      { key: 'supply-chain', message: 'Omitting --only-binary can lead to the execution of setup scripts.' },
      { key: 'http', message: 'Using HTTP protocol is insecure. Use HTTPS instead.' },
      { key: 'rename', message: 'Rename field report_sections to prevent any misunderstanding.' }
    ]);
    expect(selected.map(issue => issue.key)).toEqual(['rename']);
    expect(triage.skippedIssues.map(item => item.issue.key)).toEqual(['bidi', 'supply-chain', 'http']);
  });

  test('Scout refuses to fabricate issues without configuration', async () => {
    await expect(new Scout({}).fetchOpenIssues()).rejects.toThrow('refusing to fabricate issues');
  });

  test('readConfig validates target and explicit model settings', () => {
    expect(() => readConfig({})).toThrow('TARGET_REPO');
    const config = readConfig({
      TARGET_REPO: 'someone/tradingagents-fork', SONAR_TOKEN: 'sonar-test',
      SONAR_PROJECT_KEY: 'project-test', GITHUB_TOKEN: 'github-test', LLM_MODEL: 'model-test',
      LLM_PROVIDERS: 'google,openai'
    });
    expect(config.targetRepo).toBe('someone/tradingagents-fork');
    expect(config.llmModel).toBe('model-test');
    expect(config.llmProviders).toEqual(['google', 'openai']);
    expect(config.tirionAllowedDomains).toEqual(['generativelanguage.googleapis.com']);
    expect(config.maxIssuesPerRun).toBe(8);
    expect(readConfig({
      TARGET_REPO: 'someone/tradingagents-fork', SONAR_TOKEN: 'sonar-test',
      SONAR_PROJECT_KEY: 'project-test', GITHUB_TOKEN: 'github-test', LLM_MODEL: 'model-test',
      MAX_ISSUES_PER_RUN: '1', TIRION_BIN: '/opt/tirion/bin/tirion'
    }).maxIssuesPerRun).toBe(1);
    expect(readConfig({
      TARGET_REPO: 'someone/tradingagents-fork', SONAR_TOKEN: 'sonar-test',
      SONAR_PROJECT_KEY: 'project-test', GITHUB_TOKEN: 'github-test', LLM_MODEL: 'model-test',
      TIRION_BIN: '/opt/tirion/bin/tirion'
    }).tirionBin).toBe('/opt/tirion/bin/tirion');
  });

  test('Reporter distinguishes verified fixes from failures', () => {
    const originalCwd = process.cwd();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-report-'));
    try {
      process.chdir(directory);
      const reportPath = new Reporter().writeMorningReport(
        [
          { issue: { key: 'ABC-1', message: 'Small issue' }, success: true, prUrl: 'https://example.test/pr/1' },
          { issue: { key: 'ABC-2', message: 'Design choice' }, success: false, reason: 'Needs a human decision' }
        ],
        { runId: 'test-run' }
      );
      const report = fs.readFileSync(reportPath, 'utf8');
      expect(report).toContain('Verified with passing gate and resolved issue: 1');
      expect(report).toContain('https://example.test/pr/1');
      expect(report).toContain('ABC-2');
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('run ids are stable within a polling interval', () => {
    expect(currentRunId(3600001, 3600000)).toBe(currentRunId(7199999, 3600000));
    expect(currentRunId(7200000, 3600000)).not.toBe(currentRunId(3600001, 3600000));
  });

  test('HTTP 429 is retried with exponential backoff', async () => {
    let calls = 0;
    const value = await retryWithBackoff(async () => {
      calls += 1;
      if (calls < 3) throw { response: { status: 429 } };
      return 'ok';
    }, 2, 0);
    expect(value).toBe('ok');
    expect(calls).toBe(3);
  });

  test('Tirion failure logging classifies errors without printing their details', () => {
    expect(tirionFailureCategory('permission denied on network requests')).toBe('network access denied');
    expect(tirionFailureCategory('HTTP 429 quota exceeded')).toBe('rate limited');
    expect(tirionFailureCategory('random private output')).toBe('failed; details unavailable in the session summary');
  });

  test('Fixer passes only model credentials to Tirion and never force-pushes', async () => {
    const calls = [];
    const exec = (file, args, options = {}) => {
      calls.push({ file, args, options });
      if (file === 'git' && args.includes('get-url')) return 'https://github.com/owner/fork.git\n';
      if (file === 'git' && args.includes('--list')) return '';
      if (file === 'git' && args.includes('--name-only')) return 'src/example.py\n';
      return '';
    };
    const fakeFs = { existsSync: () => true, mkdirSync: jest.fn() };
    const fixer = new Fixer({
      targetRepo: 'owner/fork', targetDir: '/tmp/fork', githubToken: 'secret-github',
      geminiApiKey: 'secret-gemini', llmModel: 'chosen-model', llmProviders: ['gemini']
    }, { exec, fs: fakeFs });

    const branch = await fixer.fixIssue({ key: 'ABC-1', message: 'unused value' });
    const tirion = calls.find(call => call.file === 'tirion');
    expect(branch).toMatch(/^night-shift\//);
    expect(tirion.args).toContain('--prompt-permission-mode');
    expect(tirion.args).toContain('allow-and-record');
    expect(tirion.args).toContain('--allow-network=generativelanguage.googleapis.com');
    expect(tirion.args).toContain('chosen-model');
    expect(tirion.options.env).toMatchObject({ PATH: process.env.PATH, HOME: process.env.HOME, GEMINI_API_KEY: 'secret-gemini' });
    expect(tirion.options.env).not.toHaveProperty('GITHUB_TOKEN');
    expect(tirion.options.env).not.toHaveProperty('SONAR_TOKEN');
    expect(tirion.file).toBe('tirion');
    const pushes = calls.filter(call => call.file === 'git' && call.args.includes('push'));
    expect(pushes).toHaveLength(1);
    expect(pushes[0].args).not.toContain('--force');
    expect(pushes[0].args).not.toContain('main');
  });

  test('Fixer tries Tirion provider profiles in configured order after a failed session', async () => {
    const calls = [];
    const exec = (file, args) => {
      if (file === 'git' && args.includes('get-url')) return 'https://github.com/owner/fork.git';
      if (file === 'git' && args.includes('--list')) return '';
      if (file === 'git' && args.includes('--name-only')) return 'src/example.py';
      return '';
    };
    const fixer = new Fixer({
      targetRepo: 'owner/fork', targetDir: '/tmp/fork', llmModel: 'model-x',
      llmProviders: ['first', 'second']
    }, {
      exec,
      fs: { existsSync: () => true, mkdirSync: jest.fn() },
      runTirion: async input => {
        calls.push(input.profile);
        if (input.profile === 'first') {
          const error = new Error('provider failed');
          error.stderr = 'HTTP 429 rate limit';
          throw error;
        }
      }
    });
    await fixer.fixIssue({ key: 'ABC-2', message: 'small issue' });
    expect(calls).toEqual(['first', 'second']);
  });

  test('supervised Tirion waits for the terminal session and sends a headless prompt', async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-tirion-'));
    let startInput;
    let waitedFor;
    let disposed = false;
    class FakeSupervisor {
      async start(input) { startInput = input; return { id: 'session-1', status: 'running' }; }
      async wait(id) { waitedFor = id; return { id, status: 'succeeded' }; }
      dispose() { disposed = true; }
    }
    class FakeSandbox { constructor(options) { this.options = options; } }
    class FakeStore { constructor(filePath) { this.filePath = filePath; } }
    const core = {
      LocalSandbox: FakeSandbox,
      SubagentSupervisor: FakeSupervisor,
      FileSubagentSessionStore: FakeStore,
      createShellSubagentProfile: options => options
    };
    try {
      const session = await superviseTirion({
        task: 'fix the small issue', args: ['--mode', 'build', '--prompt', 'fix the small issue'],
        profile: 'gemini', targetDir, env: { PATH: '/bin', HOME: '/tmp', GEMINI_API_KEY: 'secret' }
      }, { core, omegaHome: targetDir });
      expect(waitedFor).toBe('session-1');
      expect(startInput.profile.args).toContain('fix the small issue');
      expect(startInput).not.toHaveProperty('stdin');
      expect(session.status).toBe('succeeded');
      expect(disposed).toBe(true);
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test('supervised Tirion forwards Omega failure fields to the fixer classifier', async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-tirion-failure-'));
    class FakeSupervisor {
      async start() { return { id: 'session-failed', status: 'running' }; }
      async wait(id) {
        return { id, status: 'failed', error: 'worker_failed', result: { stderr: 'network permission denied', stdout: '' } };
      }
      dispose() {}
    }
    const core = {
      LocalSandbox: class {},
      SubagentSupervisor: FakeSupervisor,
      FileSubagentSessionStore: class {},
      createShellSubagentProfile: options => options
    };
    try {
      await expect(superviseTirion({
        task: 'test', args: ['--prompt', 'test'], profile: 'google', targetDir,
        env: { PATH: '/bin', HOME: '/tmp' }
      }, { core, omegaHome: targetDir })).rejects.toMatchObject({
        message: 'worker_failed',
        stderr: 'network permission denied'
      });
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test('Verifier accepts only a passing PR gate with the issue gone', async () => {
    const calls = [];
    const exec = (file, args) => {
      calls.push({ file, args });
      if (file === 'git' && args.includes('--name-only')) return 'src/fix.py\n';
      if (file === 'git' && args.includes('ls-files')) return 'tests/test_fix.py';
      if (file === 'gh' && args[1] === 'list') return '';
      if (file === 'gh' && args[1] === 'create') return 'https://github.com/owner/fork/pull/12\n';
      return '';
    };
    const http = {
      get: jest.fn(async url => url.includes('api.github.com')
        ? { data: [] }
        : url.includes('qualitygates')
          ? { data: { projectStatus: { status: 'OK' } } }
          : { data: { issues: [] } }),
      post: jest.fn(async () => ({ data: { number: 12, html_url: 'https://github.com/owner/fork/pull/12' } }))
    };
    const verifier = new Verifier({
      targetDir: '/tmp/fork', targetRepo: 'owner/fork', githubToken: 'token', sonarToken: 'sonar',
      sonarProjectKey: 'project', sonarMaxPolls: 1
    }, { exec, http, sleep: jest.fn() });
    const result = await verifier.verifyAndPullRequest({ key: 'ABC-1', message: 'unused value' }, 'night-shift/abc-1');
    expect(result.success).toBe(true);
    const githubPost = http.post.mock.calls[0];
    expect(githubPost[0]).toContain('/repos/owner/fork/pulls');
    expect(githubPost[1]).toMatchObject({ base: 'main', head: 'owner:night-shift/abc-1' });
    expect(githubPost[2].headers.Authorization).toBe('Bearer token');
  });

  test('Verifier rejects a passing gate while the targeted issue remains open', async () => {
    const exec = (file, args) => {
      if (file === 'git' && args.includes('--name-only')) return 'src/fix.py';
      if (file === 'git' && args.includes('ls-files')) return 'tests/test_fix.py';
      return '';
    };
    const http = {
      get: jest.fn(async url => url.includes('api.github.com')
        ? { data: [] }
        : url.includes('qualitygates')
          ? { data: { projectStatus: { status: 'OK' } } }
          : { data: { issues: [{ key: 'ABC-1' }] } }),
      post: jest.fn(async () => ({ data: { number: 13, html_url: 'https://github.com/owner/fork/pull/13' } }))
    };
    const verifier = new Verifier({
      targetDir: '/tmp/fork', targetRepo: 'owner/fork', githubToken: 'token', sonarToken: 'sonar',
      sonarProjectKey: 'project', sonarMaxPolls: 1
    }, { exec, http });
    const result = await verifier.verifyAndPullRequest({ key: 'ABC-1', message: 'unused value' }, 'night-shift/abc-1');
    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/did not confirm/);
  });

  test('Omega workflow persists checkpoints and resumes a finished run without repeating its tool', async () => {
    const core = await import('@future-agi/omega-core');
    const checkpointDir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-omega-'));
    let calls = 0;
    const echo = core.tool({
      name: 'test_echo',
      description: 'Return a test value.',
      inputSchema: { value: 'string' },
      execute: ({ value }) => { calls += 1; return { value }; }
    });
    const steps = [
      core.inputStep(),
      core.toolStep('echo', echo, { arguments: { value: '{{input.value}}' } }),
      core.outputStep('result', { inputFrom: 'nodes.echo.content' })
    ];
    const first = await runOmegaWorkflow({ id: 'unit-resume', name: 'Unit resume', input: { value: 'kept' }, tools: [echo], steps, checkpointDir });
    const second = await runOmegaWorkflow({ id: 'unit-resume', name: 'Unit resume', input: { value: 'ignored' }, tools: [echo], steps, checkpointDir });
    expect(first).toEqual({ value: 'kept' });
    expect(second).toEqual({ value: 'kept' });
    expect(calls).toBe(1);
    expect(fs.readdirSync(checkpointDir)).toHaveLength(1);
    fs.rmSync(checkpointDir, { recursive: true, force: true });
  });
});
