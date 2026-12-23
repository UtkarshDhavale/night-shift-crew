const fs = require('fs');
const path = require('path');
const { safeId, logMessage } = require('./utils');

let corePromise;
function omegaCore() {
  if (!corePromise) corePromise = import('@future-agi/omega-core');
  return corePromise;
}

async function superviseTirion({ task, args, profile, targetDir, env, command = 'tirion' }, dependencies = {}) {
  const core = dependencies.core || await omegaCore();
  const root = fs.realpathSync(targetDir);
  const omegaHome = dependencies.omegaHome || process.env.OMEGA_HOME || path.join(process.cwd(), 'runs', 'state', 'omega-home');
  fs.mkdirSync(omegaHome, { recursive: true });
  process.env.OMEGA_HOME = omegaHome;
  const sandbox = new core.LocalSandbox({
    mode: 'local',
    root,
    inheritEnv: false,
    confineShell: 'auto',
    network: 'full'
  });
  const storePath = path.join(process.cwd(), 'runs', 'state', 'omega', 'tirion-sessions.json');
  const supervisor = new core.SubagentSupervisor({
    supervisorId: 'night-shift-crew-tirion',
    store: new core.FileSubagentSessionStore(storePath),
    maxDepth: 1,
    maxConcurrent: 1
  });
  const profileEnv = {};
  if (env.PATH) profileEnv.PATH = env.PATH;
  if (env.HOME) profileEnv.HOME = env.HOME;
  if (env.TMPDIR) profileEnv.TMPDIR = env.TMPDIR;
  profileEnv.OMEGA_HOME = omegaHome;
  if (env.GEMINI_API_KEY) profileEnv.GEMINI_API_KEY = env.GEMINI_API_KEY;
  try {
    const started = await supervisor.start({
      task,
      profile: core.createShellSubagentProfile({
        id: `tirion-${profile}`,
        name: 'Tirion Fixer',
        runtime: 'code-agent',
        command,
        args,
        env: profileEnv,
        timeoutMs: 20 * 60 * 1000,
        description: 'Apply a small issue fix on the assigned branch; never commit or push.'
      }),
      sandbox,
      cwd: root,
      traceValueFree: true
    });
    const session = await supervisor.wait(started.id);
    logMessage('OMEGA', `Tirion supervised session ${session.id} finished with ${session.status}`);
    if (session.status !== 'succeeded') {
      const detail = session.error || session.result?.summary || `Omega-supervised Tirion session ended with ${session.status}`;
      const error = new Error(String(detail));
      error.stderr = session.result?.stderr || '';
      error.stdout = session.result?.stdout || '';
      throw error;
    }
    return session;
  } finally {
    supervisor.dispose();
  }
}

function atomicJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tempPath, filePath);
}

function checkpointPath(id) {
  return path.join(process.cwd(), 'runs', 'state', 'omega', `${safeId(id)}.json`);
}

async function runOmegaWorkflow({ id, name, input, tools, steps, checkpointDir }) {
  const core = await omegaCore();
  const registry = new core.ToolRegistry({ validateInput: true });
  for (const definition of tools) registry.register(definition);
  const runtime = new core.OmegaRuntime({ tools: registry });
  const checkpointFile = checkpointDir ? path.join(checkpointDir, `${safeId(id)}.json`) : checkpointPath(id);
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const workflow = core.defineWorkflow({ id: safeId(id), name, steps }).workflow;
  const runner = new core.AgentWorkflowRunner({
    runtime,
    maxSupersteps: 24,
    durability: 'sync',
    onEvent: event => {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
        atomicJson(checkpointFile, { workflowId: event.workflowId, checkpoint: event.checkpoint });
        logMessage('OMEGA', `${name} checkpoint ${event.checkpoint.phase} at superstep ${event.checkpoint.superstep}`);
      }
    }
  });

  const result = saved?.checkpoint
    ? await runner.resume(workflow, { input }, { checkpoint: saved.checkpoint })
    : await runner.run(workflow, { input });
  if (result.status !== 'succeeded') {
    throw new Error(`Omega workflow ${name} ended with ${result.status}${result.statusReason ? `: ${result.statusReason}` : ''}`);
  }
  return result.output;
}

async function runCrewCycle({ runId, scout, triage }) {
  const core = await omegaCore();
  const scoutTool = core.tool({
    name: 'scout_sonar_issues',
    description: 'Scout reads open SonarQube issues from the configured project.',
    inputSchema: { runId: 'string' },
    execute: () => scout.fetchOpenIssues()
  });
  const triageTool = core.tool({
    name: 'triage_issues',
    description: 'Triage picks safe, small issues and skips work requiring design decisions.',
    inputSchema: { issues: { type: 'array', items: { type: 'object', additionalProperties: true } } },
    execute: ({ issues }) => triage.selectIssues(issues)
  });
  return runOmegaWorkflow({
    id: `cycle-${runId}`,
    name: 'Night Shift Scout and Triage',
    input: { runId },
    tools: [scoutTool, triageTool],
    steps: [
      core.inputStep(),
      core.toolStep('scout', scoutTool, { arguments: { runId: '{{input.runId}}' }, label: 'Scout' }),
      core.toolStep('triage', triageTool, { arguments: { issues: '{{nodes.scout.content}}' }, label: 'Triage' }),
      core.outputStep('selected_issues', { inputFrom: 'nodes.triage.content' })
    ]
  });
}

async function runIssueAttempt({ runId, issue, attempt, fixer, verifier }) {
  const core = await omegaCore();
  const fixerTool = core.tool({
    name: 'fix_issue_with_tirion',
    description: 'Fixer uses Tirion on a per-issue branch and pushes the candidate branch.',
    inputSchema: { issue: { type: 'object', additionalProperties: true } },
    execute: async ({ issue: selected }) => ({ branchName: await fixer.fixIssue(selected) })
  });
  const verifierTool = core.tool({
    name: 'verify_issue_and_pull_request',
    description: 'Verifier checks Python, opens or reuses a pull request, and confirms Sonar status.',
    inputSchema: {
      issue: { type: 'object', additionalProperties: true },
      branchName: 'string'
    },
    execute: ({ issue: selected, branchName }) => verifier.verifyAndPullRequest(selected, branchName)
  });
  return runOmegaWorkflow({
    id: `${runId}-${issue.key}-attempt-${attempt}`,
    name: `Issue ${issue.key} attempt ${attempt}`,
    input: issue,
    tools: [fixerTool, verifierTool],
    steps: [
      core.inputStep(),
      core.toolStep('fix', fixerTool, { arguments: { issue: '{{input}}' }, label: 'Fixer: Tirion edit and branch' }),
      core.toolStep('verify', verifierTool, {
        arguments: { issue: '{{input}}', branchName: '{{nodes.fix.content.branchName}}' },
        label: 'Verifier: checks, pull request, and Sonar gate'
      }),
      core.outputStep('result', { inputFrom: 'nodes.verify.content' })
    ]
  });
}

async function runReporter({ runId, reporter, results }) {
  const core = await omegaCore();
  const reportTool = core.tool({
    name: 'write_morning_report',
    description: 'Reporter writes the honest morning report for this crew run.',
    inputSchema: {
      runId: 'string',
      results: { type: 'array', items: { type: 'object', additionalProperties: true } }
    },
    execute: ({ runId: id, results: reportResults }) => ({ reportPath: reporter.writeMorningReport(reportResults, { runId: id }) })
  });
  return runOmegaWorkflow({
    id: `report-${runId}`,
    name: 'Night Shift Reporter',
    input: { runId, results },
    tools: [reportTool],
    steps: [
      core.inputStep(),
      core.toolStep('report', reportTool, { arguments: { runId: '{{input.runId}}', results: '{{input.results}}' }, label: 'Reporter' }),
      core.outputStep('report_path', { inputFrom: 'nodes.report.content' })
    ]
  });
}

module.exports = { runCrewCycle, runIssueAttempt, runReporter, runOmegaWorkflow, superviseTirion, atomicJson };
