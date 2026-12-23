const axios = require('axios');
const { logMessage, retryWithBackoff } = require('./utils');

class Scout {
  constructor(config) {
    this.sonarToken = config.sonarToken;
    this.sonarOrg = config.sonarOrg;
    this.sonarProjectKey = config.sonarProjectKey;
  }

  async fetchOpenIssues() {
    logMessage('SCOUT', 'Fetching open issues from SonarQube Cloud API...');
    if (!this.sonarToken || !this.sonarProjectKey) {
      throw new Error('SONAR_TOKEN and SONAR_PROJECT_KEY are required; refusing to fabricate issues');
    }

    try {
      const response = await retryWithBackoff(async () => {
        return await axios.get('https://sonarcloud.io/api/issues/search', {
          params: {
            projectKeys: this.sonarProjectKey,
            organization: this.sonarOrg || undefined,
            resolved: 'false',
            ps: 100
          },
          auth: {
            username: this.sonarToken,
            password: ''
          }
        });
      });

      const issues = (response.data.issues || []).map(issue => ({
        key: issue.key,
        message: issue.message || issue.rule || 'SonarQube issue',
        severity: issue.severity,
        type: issue.type,
        component: issue.component,
        line: issue.line,
        rule: issue.rule
      }));
      logMessage('SCOUT', `Found ${issues.length} open issues from SonarQube Cloud.`);
      return issues;
    } catch (error) {
      logMessage('SCOUT', `Error fetching issues from SonarQube: ${error.message}`);
      throw error;
    }
  }
}

class Triage {
  constructor(maxIssues = 8) {
    if (!Number.isInteger(maxIssues) || maxIssues < 1 || maxIssues > 8) {
      throw new Error('MAX_ISSUES_PER_RUN must be an integer from 1 to 8');
    }
    this.maxIssues = maxIssues;
  }

  selectIssues(issues) {
    logMessage('TRIAGE', `Triaging ${issues.length} issues...`);
    // Choose safe, small, clearly fixable issues, skip anything needing design decision, cap at 8 per run
    const designDecision = /\b(redesign|architecture|design decision|security overhaul|migration|rewrite|large[- ]scale|breaking change|restructure)\b|dependency versions are not predictable|lock file.{0,50}(missing|absent)|missing.{0,50}lock file|without locking resolved versions|only-binary|setup scripts|bidirectional character|bidi(?:rectional)? control|don't use `?pytz|pytz.{0,30}python 3\.9|using http protocol is insecure/i;
    const candidates = [];
    this.skippedIssues = [];
    for (const issue of issues) {
      if (!issue || !issue.key || !issue.message) continue;
      if (designDecision.test(issue.message)) {
        this.skippedIssues.push({ issue, reason: 'Skipped during triage: needs human review or repository-specific context' });
      } else candidates.push(issue);
    }
    const capped = candidates.slice(0, this.maxIssues);
    for (const issue of candidates.slice(this.maxIssues)) {
      this.skippedIssues.push({ issue, reason: `Deferred during triage: the per-run limit is ${this.maxIssues} issue(s)` });
    }
    logMessage('TRIAGE', `Selected ${capped.length} issues after triage (configured maximum is ${this.maxIssues}).`);
    return capped;
  }
}

module.exports = { Scout, Triage };
