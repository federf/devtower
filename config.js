import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Per-developer settings live outside the repo: ~/.config/devtower/config.json
// (DEVTOWER_CONFIG overrides the path). `npm run setup` writes it. Secrets never go here.

export const APP = 'devtower';
export const CONFIG_DIR = process.env.DEVTOWER_CONFIG_DIR || path.join(os.homedir(), '.config', APP);
export const CONFIG_FILE = process.env.DEVTOWER_CONFIG || path.join(CONFIG_DIR, 'config.json');

const expandHome = (p) => (typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

export const DEFAULTS = {
  user: { name: '' },
  // Token-based providers; all off until ticked in Config. Off = no requests, no errors, no cached data shown.
  providers: { jira: { enabled: false }, slack: { enabled: false }, clockify: { enabled: false }, mirror: { enabled: false } },
  mirror: { site: '', issueUrl: '{site}/work/issue/{key}' }, // issueUrl: link template (empty = this default); Bemmoly (Jira replacement), behind the VPN; token in the keychain
  reposDir: '~/Projects',
  github: {
    org: '',            // GitHub org for ticket → PR search and master health
    coreRepos: [],      // repos whose default branch is watched ("Master y métricas")
  },
  jira: {
    site: '',           // https://your-company.atlassian.net
    email: '',          // account email for the API token
    cloudId: '',        // only for the Claude fallback (setup fills it)
    ticketPattern: '[A-Z][A-Z0-9]{1,9}-\\d{1,7}',
    supportLabels: [],  // labels of customer-reported issues (close flow asks for impersonate validation)
  },
  slack: { userId: '' }, // fallback mode (Claude) only; the API token resolves it automatically
  deployCheck: {
    command: '',        // e.g. "~/scripts/is-on-prod.sh {url}" — exit 0 prod, 2 not merged, 3 no tag, 4 pending
    repos: [],          // owner/repo list the command can verify
  },
  links: [],            // ⌘K quick access: [{ name, url, icon, group }]
  workweek: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', skipOffDays: true }, // normal hours for the metrics (0 = domingo)
  logs: { hint: '' },
  clockify: { workspaceId: '' }, // filled when the API key is linked
  gmail: { days: 3, onlyDirect: true, excludeSenders: ['notifications@github.com', 'noreply', 'no-reply'] }, // what counts as an email that needs you
  // Claude analyzes the cases not reviewed yet (read-only), once a day at `at` (24h, in `timezone`; empty = system time), at most `maxPerRun` per run
  cases: { auto: true, at: '08:00', timezone: '', maxPerRun: 15 }, // timezone '' = the system clock
  notify: { native: false, slack: false, jira: false, github: false, master: false, claude: false, slackNative: false },   // how Claude should search production logs (e.g. which skills/MCP to use)
};

const merge = (base, extra) => {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  }
  return out;
};

export const loadConfig = (file = CONFIG_FILE) => {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') console.error(`No se pudo leer ${file}: ${error.message}`);
  }
  const config = merge(DEFAULTS, raw);
  config.reposDir = expandHome(config.reposDir);
  config.jira.site = String(config.jira.site || '').replace(/\/+$/, '');
  config.mirror.site = String(config.mirror.site || '').replace(/\/+$/, '');
  config.mirror.issueUrl = String(config.mirror.issueUrl || DEFAULTS.mirror.issueUrl).replace('{site}', config.mirror.site); // empty = default
  config.deployCheck.command = expandHome(config.deployCheck.command);
  config.configured = fs.existsSync(file);
  return config;
};

// what the browser may see: no emails, ids or commands
export const publicConfig = (c) => ({
  trackerName: [c.providers.mirror.enabled && 'Mirror', c.providers.jira.enabled && 'Jira'].filter(Boolean).join(' y '),
  ticketUrl: c.providers.mirror.enabled ? c.mirror.issueUrl : c.jira.site ? `${c.jira.site}/browse/{key}` : '', app: APP, configured: c.configured, userName: c.user.name, jiraSite: c.jira.site,
  ticketPattern: c.jira.ticketPattern, providers: { jira: c.providers.jira.enabled, slack: c.providers.slack.enabled, clockify: c.providers.clockify.enabled, mirror: c.providers.mirror.enabled }, githubOrg: c.github.org, deployCheck: Boolean(c.deployCheck.command), logsHint: c.logs.hint,
});
