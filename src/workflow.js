const { execFileSync } = require('child_process');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { logMessage, retryWithBackoff, safeId, redact, createPrivateTempDir, removePrivateTempDir } = require('./utils');

function tirionFailureCategory(detail = '') {
  const text = String(detail);
  if (/429|rate.?limit|too many requests|quota exceeded/i.test(text)) return 'rate limited';
  if (/network.{0,40}(denied|blocked|permission)|permission.{0,40}network/i.test(text)) return 'network access denied';
  if (/401|403|unauthori[sz]ed|invalid.{0,15}(key|credential)|authentication failed/i.test(text)) return 'provider authentication failed';
  if (/unknown model|model.{0,20}(not found|unavailable|unsupported)/i.test(text)) return 'model unavailable';
  if (/timed? ?out|timeout/i.test(text)) return 'timed out';
  if (/permission.{0,20}(denied|ask|approval)|approval.{0,20}(required|denied)/i.test(text)) return 'permission or approval denied';
  if (/enoent|not found|cannot execute|failed to spawn/i.test(text)) return 'Tirion executable could not run';
  return 'failed; details unavailable in the session summary';
}

const runFile = (file, args, options = {}) => execFileSync(file, args, {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  ...options
});

class Fixer {
  constructor(config, dependencies = {}) {
    this.targetRepo = config.targetRepo;
    this.targetDir = config.targetDir || path.join(process.cwd(), 'target_repo');
    this.githubToken = config.githubToken;
    this.geminiApiKey = config.geminiApiKey;
    this.tirionBin = config.tirionBin || 'tirion';
    this.tirionAllowedDomains = config.tirionAllowedDomains || ['generativelanguage.googleapis.com'];
    this.llmModel = config.llmModel;
    this.providerProfiles = (config.llmProviders || ['google']).map(value => value.trim()).filter(Boolean);
    this.exec = dependencies.exec || runFile;
    this.fs = dependencies.fs || fs;
    this.runTirion = dependencies.runTirion;
  }

  branchName(issue) {
    return `night-shift/${safeId(issue.key)}`;
  }

  ensureTargetRepo() {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(this.targetRepo || '')) {
      throw new Error('TARGET_REPO must be configured as owner/repository');
    }
    logMessage('FIXER', 'Ensuring the configured target repository checkout is present');
    if (!this.fs.existsSync(this.targetDir)) {
      this.fs.mkdirSync(path.dirname(this.targetDir), { recursive: true });
      this.exec('git', ['clone', `https://github.com/${this.targetRepo}.git`, this.targetDir]);
    }
    const remote = this.exec('git', ['-C', this.targetDir, 'remote', 'get-url', 'origin']).trim();
    const normalizedRemote = remote.replace(/\.git$/, '').replace(/^https:\/\/github\.com\//, '').replace(/^git@github\.com:/, '');
    if (normalizedRemote.toLowerCase() !== this.targetRepo.toLowerCase()) {
      throw new Error('TARGET_DIR origin does not match TARGET_REPO; refusing to operate on another repository');
    }
    this.exec('git', ['-C', this.targetDir, 'fetch', 'origin', 'main']);
  }

  async fixIssue(issue) {
    this.ensureTargetRepo();
    const branchName = this.branchName(issue);
    if (branchName === 'main' || branchName.startsWith('main/')) throw new Error('Refusing to work on main');

    const existingBranch = this.exec('git', ['-C', this.targetDir, 'branch', '--list', branchName]).trim();
    if (existingBranch) this.exec('git', ['-C', this.targetDir, 'checkout', branchName]);
    else this.exec('git', ['-C', this.targetDir, 'checkout', '-b', branchName, 'origin/main']);

    const prompt = [
      `Fix this SonarQube issue in the target Python repository.`,
      `Issue key: ${issue.key}`,
      `Message: ${issue.message}`,
      `File: ${issue.component || 'not specified'}${issue.line ? `:${issue.line}` : ''}`,
      'Make the smallest safe fix, add or update a focused test when useful, and do not commit, push, merge, or open a pull request.'
    ].join('\n');

    const privateTempDir = createPrivateTempDir();
    const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: privateTempDir };
    if (this.geminiApiKey) baseEnv.GEMINI_API_KEY = this.geminiApiKey;
    const profiles = this.providerProfiles.length ? this.providerProfiles : ['google'];
    let tirionError;
    try {
      for (const profile of profiles) {
        try {
          logMessage('FIXER', `Running Tirion for ${issue.key} with a configured provider profile`);
          const args = [
            '--mode', 'build',
            '--build-provider-profile', profile,
            '--build-base-model', this.llmModel,
            '--prompt-permission-mode', 'allow-and-record',
            `--allow-network=${this.tirionAllowedDomains.join(',')}`,
            '--prompt', prompt
          ];
          if (this.runTirion) await this.runTirion({ task: prompt, args, profile, targetDir: this.targetDir, env: baseEnv, command: this.tirionBin });
          else {
            this.exec(this.tirionBin, args, { cwd: this.targetDir, env: baseEnv });
          }
          tirionError = null;
          break;
        } catch (error) {
          const detail = `${error.stderr || ''} ${error.stdout || ''} ${error.message || ''}`;
          tirionError = error;
          const cause = tirionFailureCategory(detail);
          logMessage('FIXER', `Tirion ${cause}; trying the next configured provider if available.`);
        }
      }
    } finally {
      removePrivateTempDir(privateTempDir);
    }
    if (tirionError) throw new Error(`Tirion exhausted configured provider profiles for ${issue.key}`);

    this.exec('git', ['-C', this.targetDir, 'add', '-A', '--', '.', ':!.env', ':!.env.*', ':!**/.env', ':!**/.env.*']);
    const staged = this.exec('git', ['-C', this.targetDir, 'diff', '--cached', '--name-only']).trim();
    if (staged) {
      this.exec('git', ['-C', this.targetDir, 'diff', '--cached', '--check']);
      this.exec('git', ['-C', this.targetDir, 'commit', '-m', `fix(${issue.key}): resolve SonarQube issue`]);
    } else {
      const ahead = Number(this.exec('git', ['-C', this.targetDir, 'rev-list', '--count', 'origin/main..HEAD']).trim());
      if (!ahead) {
        logMessage('FIXER', `Tirion completed without changes for ${issue.key}; no branch will be pushed and no PR will be opened.`);
        throw new Error(`Tirion made no changes for ${issue.key}`);
      }
      logMessage('FIXER', `Reusing ${ahead} existing issue-branch commit(s) for ${issue.key}`);
    }

    const pushEnv = { ...process.env };
    if (this.githubToken) {
      const auth = Buffer.from(`x-access-token:${this.githubToken}`).toString('base64');
      pushEnv.GIT_CONFIG_COUNT = '1';
      pushEnv.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
      pushEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${auth}`;
    }
    this.exec('git', ['-C', this.targetDir, 'push', '--set-upstream', 'origin', branchName], { env: pushEnv });
    return branchName;
  }
}

class Verifier {
  constructor(config, dependencies = {}) {
    this.targetDir = config.targetDir || path.join(process.cwd(), 'target_repo');
    this.targetRepo = config.targetRepo;
    this.githubToken = config.githubToken;
    this.sonarToken = config.sonarToken;
    this.sonarOrg = config.sonarOrg;
    this.sonarProjectKey = config.sonarProjectKey;
    this.exec = dependencies.exec || runFile;
    this.http = dependencies.http || axios;
    this.sleep = dependencies.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.maxPolls = Number(config.sonarMaxPolls || 20);
    this.pollMs = Number(config.sonarPollMs || 15000);
  }

  runLocalChecks(branchName) {
    const changed = this.exec('git', ['-C', this.targetDir, 'diff', '--name-only', 'origin/main...HEAD'])
      .split(/\r?\n/).filter(file => file.endsWith('.py'));
    if (!changed.length) return { success: false, reason: 'No changed Python files found for compileall' };
    this.exec('python3', ['-m', 'compileall', ...changed], { cwd: this.targetDir });

    const testFiles = this.exec('git', ['-C', this.targetDir, 'ls-files', '*test*.py', 'tests/**']).trim();
    if (!testFiles) return { success: true, pytest: 'no tests found; skipped' };
    const privateTempDir = createPrivateTempDir();
    const safeEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: privateTempDir };
    try {
      this.exec('python3', ['-m', 'pytest', '-q'], { cwd: this.targetDir, env: safeEnv });
      return { success: true, pytest: 'passed without API credentials' };
    } catch (error) {
      return { success: false, reason: `pytest failed without API credentials: ${error.message}` };
    } finally {
      removePrivateTempDir(privateTempDir);
    }
  }

  async ensurePullRequest(issue, branchName) {
    if (!this.githubToken) throw new Error('GITHUB_TOKEN is required to open a pull request');
    const [owner] = this.targetRepo.split('/');
    const endpoint = `https://api.github.com/repos/${this.targetRepo}/pulls`;
    const headers = {
      Authorization: `Bearer ${this.githubToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    const lookup = () => retryWithBackoff(() => this.http.get(endpoint, {
      params: { state: 'open', base: 'main', head: `${owner}:${branchName}`, per_page: 100 },
      headers
    }));
    const existing = await lookup();
    if (existing.data?.length) {
      const pr = existing.data[0];
      return { number: pr.number, url: pr.html_url };
    }
    let created;
    try {
      created = await retryWithBackoff(() => this.http.post(endpoint, {
        title: `fix(${issue.key}): resolve SonarQube issue`,
        head: `${owner}:${branchName}`,
        base: 'main',
        body: `Automated candidate for SonarQube issue ${issue.key}: ${issue.message}\n\nReview required. This pull request was not merged automatically.`
      }, { headers }));
    } catch (error) {
      // If another restarted worker created the same PR after our lookup, reuse it.
      if (error.response?.status === 422) {
        const raced = await lookup();
        if (raced.data?.length) return { number: raced.data[0].number, url: raced.data[0].html_url };
      }
      throw error;
    }
    const number = created.data?.number;
    const url = created.data?.html_url;
    if (!number || !url?.startsWith(`https://github.com/${this.targetRepo}/pull/`)) {
      throw new Error('GitHub API did not return a pull request in TARGET_REPO');
    }
    return { number, url };
  }

  async pollSonar(prNumber, issueKey) {
    if (!this.sonarToken || !this.sonarProjectKey) throw new Error('SonarQube credentials and project key are required');
    let delayMs = this.pollMs;
    for (let attempt = 1; attempt <= this.maxPolls; attempt += 1) {
      let qualityStatus;
      let remainingIssues;
      try {
        const gate = await retryWithBackoff(() => this.http.get('https://sonarcloud.io/api/qualitygates/project_status', {
          params: { projectKey: this.sonarProjectKey, pullRequest: String(prNumber), organization: this.sonarOrg || undefined },
          auth: { username: this.sonarToken, password: '' }
        }));
        qualityStatus = gate.data?.projectStatus?.status;
        const issues = await retryWithBackoff(() => this.http.get('https://sonarcloud.io/api/issues/search', {
          params: { projectKeys: this.sonarProjectKey, pullRequest: String(prNumber), issues: issueKey, resolved: 'false', ps: 10, organization: this.sonarOrg || undefined },
          auth: { username: this.sonarToken, password: '' }
        }));
        remainingIssues = (issues.data?.issues || []).length;
      } catch (error) {
        logMessage('VERIFIER', `SonarQube check attempt ${attempt} failed: ${error.message}`);
      }
      if (qualityStatus === 'OK' && remainingIssues === 0) return { success: true };
      if (qualityStatus === 'ERROR') return { success: false, reason: 'SonarQube quality gate failed' };
      logMessage('VERIFIER', `SonarQube PR ${prNumber} status ${qualityStatus || 'pending'}; targeted issue ${remainingIssues === 0 ? 'not found' : 'still open or unknown'}.`);
      if (attempt < this.maxPolls) {
        await this.sleep(delayMs);
        delayMs = Math.min(delayMs * 2, 120000);
      }
    }
    return { success: false, reason: 'SonarQube analysis did not confirm a passing gate and resolved issue before polling expired' };
  }

  async verifyAndPullRequest(issue, branchName) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(this.targetRepo || '')) throw new Error('TARGET_REPO must be configured as owner/repository');
    if (branchName === 'main' || branchName.startsWith('main/')) throw new Error('Refusing to verify or publish main');
    logMessage('VERIFIER', `Verifying ${issue.key} on ${branchName}`);
    const checks = this.runLocalChecks(branchName);
    if (!checks.success) return { success: false, reason: checks.reason };
    const pr = await this.ensurePullRequest(issue, branchName);
    const result = await this.pollSonar(pr.number, issue.key);
    return { ...result, prUrl: pr.url, pytest: checks.pytest };
  }
}

class Reporter {
  writeMorningReport(results, metadata = {}) {
    const runsDir = path.join(process.cwd(), 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const reportPath = path.join(runsDir, `morning-report-${safeId(metadata.runId || new Date().toISOString())}.md`);
    const successes = results.filter(item => item.success);
    const failures = results.filter(item => !item.success);
    const lines = [
      '# Night Shift Crew Morning Report',
      '',
      `Generated: ${new Date().toISOString()}`,
      `Run ID: ${metadata.runId || 'unknown'}`,
      '',
      '## Summary',
      '',
      `- Issues considered: ${results.length}`,
      `- Verified with passing gate and resolved issue: ${successes.length}`,
      `- Failed or needs human review: ${failures.length}`,
      '',
      '## Verified fixes',
      '',
      ...(successes.length ? successes.map(item => `- **${redact(item.issue.key)}** ${redact(item.issue.message)} — ${redact(item.prUrl)}`) : ['- None']),
      '',
      '## Failures and human decisions',
      '',
      ...(failures.length ? failures.map(item => `- **${redact(item.issue.key)}** ${redact(item.issue.message)} — ${redact(item.reason || 'Needs review')}`) : ['- None']),
      ''
    ];
    fs.writeFileSync(reportPath, lines.join('\n'), { mode: 0o600 });
    logMessage('REPORTER', `Wrote morning report ${path.basename(reportPath)}`);
    return reportPath;
  }
}

module.exports = { Fixer, Verifier, Reporter, runFile, tirionFailureCategory };
