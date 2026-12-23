const { Scout, Triage } = require('./agents');
const { Fixer, Verifier, Reporter } = require('./workflow');
const { logMessage, saveState, loadState, redact } = require('./utils');
const { runCrewCycle, runIssueAttempt, runReporter, superviseTirion } = require('./omega');

function readConfig(env = process.env) {
  const targetRepo = env.TARGET_REPO || '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetRepo)) throw new Error('TARGET_REPO must be owner/repository');
  if (!env.SONAR_TOKEN || !env.SONAR_PROJECT_KEY) throw new Error('SONAR_TOKEN and SONAR_PROJECT_KEY are required');
  if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is required for pushing issue branches');
  if (!env.LLM_MODEL) throw new Error('LLM_MODEL must be configured; there is no hardcoded model fallback');
  const maxIssuesPerRun = Number(env.MAX_ISSUES_PER_RUN || 8);
  if (!Number.isInteger(maxIssuesPerRun) || maxIssuesPerRun < 1 || maxIssuesPerRun > 8) {
    throw new Error('MAX_ISSUES_PER_RUN must be an integer from 1 to 8');
  }
  const llmProviders = (env.LLM_PROVIDERS || 'google').split(',').map(value => value.trim()).filter(Boolean);
  const tirionAllowedDomains = (env.TIRION_ALLOWED_DOMAINS || 'generativelanguage.googleapis.com')
    .split(',').map(value => value.trim()).filter(Boolean);
  if (!tirionAllowedDomains.length || tirionAllowedDomains.some(domain => !/^[A-Za-z0-9.-]+$/.test(domain))) {
    throw new Error('TIRION_ALLOWED_DOMAINS must be a comma-separated list of hostnames');
  }
  return {
    sonarToken: env.SONAR_TOKEN,
    sonarOrg: env.SONAR_ORG,
    sonarProjectKey: env.SONAR_PROJECT_KEY,
    githubToken: env.GITHUB_TOKEN,
    targetRepo,
    targetDir: env.TARGET_DIR || './target_repo',
    geminiApiKey: env.GEMINI_API_KEY,
    tirionBin: env.TIRION_BIN || 'tirion',
    tirionAllowedDomains,
    llmModel: env.LLM_MODEL,
    llmProviders,
    maxIssuesPerRun,
    sonarPollMs: env.SONAR_POLL_MS,
    sonarMaxPolls: env.SONAR_MAX_POLLS
  };
}

function currentRunId(now = Date.now(), intervalMs = Number(process.env.POLL_INTERVAL_MS || 3600000)) {
  const interval = Number.isSafeInteger(intervalMs) && intervalMs >= 60000 ? intervalMs : 3600000;
  return new Date(Math.floor(now / interval) * interval).toISOString().replace(/[:.]/g, '-');
}

async function runNightShift(config = readConfig()) {
  const runId = currentRunId();
  logMessage('MAIN', `Starting Night Shift run ${runId}`);
  const state = loadState('night-shift-state') || { completedIssues: [], issueResults: {} };
  state.completedIssues ||= [];
  state.issueResults ||= {};
  const scout = new Scout(config);
  const triage = new Triage(config.maxIssuesPerRun || 8);
  const fixer = new Fixer(config, { runTirion: superviseTirion });
  const verifier = new Verifier(config);
  const reporter = new Reporter();

  const selectedIssues = await runCrewCycle({ runId, scout, triage });
  if (!Array.isArray(selectedIssues)) throw new Error('Omega Scout/Triage workflow returned a non-list result');
  const results = triage.skippedIssues.map(({ issue, reason }) => ({ issue, success: false, reason }));

  for (const issue of selectedIssues) {
    if (state.completedIssues.includes(issue.key)) {
      const saved = state.issueResults[issue.key];
      if (saved) results.push(saved);
      logMessage('MAIN', `Skipping verified issue ${issue.key}; prior result is durable.`);
      continue;
    }

    let result;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      logMessage('MAIN', `Processing ${issue.key}, attempt ${attempt} of 2`);
      try {
        result = await runIssueAttempt({ runId, issue, attempt, fixer, verifier });
      } catch (error) {
        result = { success: false, reason: redact(error.message) };
        logMessage('MAIN', `Issue ${issue.key} attempt ${attempt} failed: ${error.message}`);
      }
      state.issueResults[issue.key] = { issue, ...result };
      saveState('night-shift-state', state);
      if (result.success) {
        if (!state.completedIssues.includes(issue.key)) state.completedIssues.push(issue.key);
        saveState('night-shift-state', state);
        break;
      }
    }
    results.push({ issue, ...(result || { success: false, reason: 'No attempt result' }) });
  }

  const report = await runReporter({ runId, reporter, results });
  logMessage('MAIN', `Night Shift run ${runId} completed; report path recorded by Omega.`);
  return { runId, selected: selectedIssues.length, results, report };
}

async function startScheduledLoop() {
  const pollIntervalMs = Number(process.env.POLL_INTERVAL_MS || 3600000);
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 60000) {
    throw new Error('POLL_INTERVAL_MS must be an integer of at least 60000');
  }
  logMessage('MAIN', 'Starting scheduled Omega crew loop at the configured interval');
  let active = false;
  const runOnce = async () => {
    if (active) return;
    active = true;
    try {
      await runNightShift();
    } catch (error) {
      logMessage('MAIN', `Scheduled run failed and will be retried on the next poll: ${error.message}`);
    } finally {
      active = false;
    }
  };
  await runOnce();
  setInterval(runOnce, pollIntervalMs);
}

if (require.main === module) {
  require('dotenv').config();
  startScheduledLoop().catch(error => {
    logMessage('MAIN', `Startup failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { readConfig, currentRunId, runNightShift, startScheduledLoop };
