const fs = require('fs');
const os = require('os');
const path = require('path');

function redact(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/(authorization\s*[:=]\s*)[^\r\n]*/gi, '$1REDACTED')
    .replace(/(\b(?:token|api[_-]?key|secret|password)\s*[:=]\s*)[^\s&;,]+/gi, '$1REDACTED')
    .replace(/\b(?:sqp|gh[pousr]|github_pat|AIzaSy)[A-Za-z0-9_\-]{8,}/g, 'REDACTED');
}

function logMessage(step, message) {
  const timestamp = new Date().toISOString();
  const runsDir = path.join(process.cwd(), 'runs');
  if (!fs.existsSync(runsDir)) {
    fs.mkdirSync(runsDir, { recursive: true });
  }
  const logFile = path.join(runsDir, 'night-shift.log');
  const logEntry = `[${timestamp}] [${step}] ${redact(message)}\n`;
  fs.appendFileSync(logFile, logEntry, { mode: 0o600 });
  console.log(logEntry.trim());
}

function saveState(stateName, stateData) {
  const stateDir = path.join(process.cwd(), 'runs', 'state');
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }
  const stateFile = path.join(stateDir, `${stateName}.json`);
  const tempFile = `${stateFile}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(stateData, null, 2), { mode: 0o600 });
  fs.renameSync(tempFile, stateFile);
  logMessage('STATE', `Saved state ${stateName}`);
}

function loadState(stateName) {
  const stateFile = path.join(process.cwd(), 'runs', 'state', `${stateName}.json`);
  if (fs.existsSync(stateFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      logMessage('STATE', `Loaded state ${stateName}`);
      return data;
    } catch (e) {
      logMessage('STATE', `Error loading state ${stateName}: ${e.message}`);
    }
  }
  return null;
}

async function retryWithBackoff(fn, retries = 5, delay = 1000) {
  try {
    return await fn();
  } catch (error) {
    const isRateLimit = error.response && [429, 503].includes(error.response.status);
    if (retries > 0 && isRateLimit) {
      logMessage('RETRY', `HTTP ${error.response.status}; retrying in ${delay}ms (attempts left: ${retries}).`);
      await new Promise(resolve => setTimeout(resolve, delay));
      return retryWithBackoff(fn, retries - 1, delay * 2);
    }
    throw error;
  }
}

function safeId(value) {
  const candidate = String(value || 'run').toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .slice(0, 48);
  let start = 0;
  let end = candidate.length;
  while (start < end && candidate.charCodeAt(start) === 45) start += 1;
  while (end > start && candidate.charCodeAt(end - 1) === 45) end -= 1;
  const slug = candidate.slice(start, end) || 'run';
  return `${slug}-${require('crypto').createHash('sha256').update(String(value)).digest('hex').slice(0, 10)}`;
}

function createPrivateTempDir(prefix = 'night-shift-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(directory, 0o700);
  return directory;
}

function removePrivateTempDir(directory) {
  fs.rmSync(directory, { recursive: true, force: true });
}

module.exports = {
  redact,
  logMessage,
  saveState,
  loadState,
  retryWithBackoff,
  safeId,
  createPrivateTempDir,
  removePrivateTempDir
};
