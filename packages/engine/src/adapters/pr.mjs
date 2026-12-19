// Is the run's pull request merged yet?
//
// The agent's job ends when the PR is open; the run's does not. Its herdr workspace and its
// worktree stay up so a reviewer can poke at them, and the thing that says they are no longer
// needed is the PR being merged — which is a GitHub question no matter which tracker the issue
// came from, because a Linear issue's PR is on GitHub too. So this is not a tracker method: it is
// one REST call about one URL, and it is the only part of weawr that reads a code host.
//
// The URL comes out of the agent's result.json, and result.json is written by a model that has
// read the issue's text, so it is not trusted to say where the token goes: `host` is what the
// machine trusts (github.com, or WEAWR_GITHUB_HOST), and a PR URL anywhere else is refused
// rather than fetched.

const PR_URL = /^https?:\/\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/pulls?\/(\d+)(?:[/?#].*)?$/;

/**
 * Does this rule follow a run past its PR? Everything in `onMerged` switched off (or the whole
 * block set to null in config.json) means no: the run is over when the agent is, as it was before
 * any of this existed.
 */
export function watchesMerge(rule) {
  const p = rule?.onMerged;
  return !!p && ['exitAgent', 'closeWorkspace', 'removeWorktree', 'comment', 'notify'].some((k) => p[k]);
}

/** { host, owner, repo, number } for a pull request URL, or null for anything else. */
export function parsePrUrl(url) {
  const m = PR_URL.exec(String(url || '').trim());
  if (!m) return null;
  return { host: m[1].toLowerCase(), owner: m[2], repo: m[3].replace(/\.git$/, ''), number: Number(m[4]) };
}

/** GitHub's REST root for a host: api.github.com for github.com, /api/v3 on GitHub Enterprise. */
export function apiBase(host) {
  return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
}

/** 'merged' | 'closed' (closed without merging) | 'open', from GitHub's pull request payload. */
export function stateOf(pr) {
  if (pr?.merged || pr?.merged_at) return 'merged';
  return pr?.state === 'closed' ? 'closed' : 'open';
}

/**
 * Does GitHub say this pull request cannot be merged because of conflicts? `mergeable_state` is
 * "dirty" for exactly that (and `mergeable` false); "blocked", "behind" and "unstable" are reviews,
 * branch protection and checks, which are not the implementer's branch being stale. `mergeable` is
 * null while GitHub is still working it out after a push — that is `null` here too: "not known
 * yet" is neither "conflicting" nor "clean", and the watcher must not act on it either way.
 */
export function conflictsOf(pr) {
  if (pr?.mergeable_state === 'dirty' || pr?.mergeable === false) return true;
  if (pr?.mergeable === true || (pr?.mergeable_state && pr.mergeable_state !== 'unknown')) return false;
  return null;
}

// Every check on the head is treated as required: branch protection's required-check APIs need
// repository admin, which the watcher does not have. A completed check run with one of these
// conclusions fails the head; success, neutral and skipped do not. A check suite's
// startup_failure is a suite conclusion, not a check-run conclusion, so completed suites are read
// separately.
const FAILED_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'stale']);
const CHECK_DETAIL_MAX = 200;

/** Trim and collapse a check's output, then cap it at about 200 characters. */
function shortCheckDetail(parts, fallback) {
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    const s = part.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    return s.length > CHECK_DETAIL_MAX ? `${s.slice(0, CHECK_DETAIL_MAX - 3).trimEnd()}...` : s;
  }
  const fb = String(fallback || '').replace(/\s+/g, ' ').trim();
  return fb.length > CHECK_DETAIL_MAX ? `${fb.slice(0, CHECK_DETAIL_MAX - 3).trimEnd()}...` : fb;
}

/**
 * Normalize failing check runs, check suites and combined statuses into { name, detail } entries.
 * Returns null for malformed payloads or when anything is still running or truncated and there is
 * no failure to report; [] means every check is complete and clean.
 */
function failedChecksOf(checkRuns, checkSuites, combined) {
  if (!Array.isArray(checkRuns.check_runs) || !Array.isArray(checkSuites.check_suites)) return null;
  if (combined.statuses !== undefined && !Array.isArray(combined.statuses)) return null;
  if (typeof combined.state !== 'string' && !Array.isArray(combined.statuses)) return null;
  const failed = [];
  let unfinished = false;
  if (typeof checkRuns.total_count === 'number' && checkRuns.total_count > checkRuns.check_runs.length) unfinished = true;
  for (const run of checkRuns.check_runs) {
    if (!run || typeof run !== 'object' || Array.isArray(run)) return null;
    if (run.status !== 'completed') { unfinished = true; continue; }
    const conclusion = String(run.conclusion || '').toLowerCase();
    if (!FAILED_CHECK_CONCLUSIONS.has(conclusion)) continue;
    failed.push({
      name: String(run.name || 'check'),
      detail: shortCheckDetail([run.output?.title, run.output?.summary, run.output?.text], conclusion),
    });
  }
  if (typeof checkSuites.total_count === 'number' && checkSuites.total_count > checkSuites.check_suites.length) unfinished = true;
  for (const suite of checkSuites.check_suites) {
    if (!suite || typeof suite !== 'object' || Array.isArray(suite)) return null;
    if (suite.status !== 'completed') { unfinished = true; continue; }
    const conclusion = String(suite.conclusion || '').toLowerCase();
    if (conclusion !== 'startup_failure') continue;
    const appSlug = typeof suite.app?.slug === 'string' && suite.app.slug.trim() ? suite.app.slug.trim() : null;
    failed.push({
      name: appSlug || `check suite ${suite.id ?? 'unknown'}`,
      detail: shortCheckDetail([`${conclusion} (${suite.status})`], conclusion),
    });
  }
  const statuses = Array.isArray(combined.statuses) ? combined.statuses : [];
  let statusEntries = false;
  for (const s of statuses) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
    const state = String(s.state || '').toLowerCase();
    if (state === 'pending') { unfinished = true; continue; }
    if (state !== 'failure' && state !== 'error') continue;
    statusEntries = true;
    failed.push({
      name: String(s.context || s.name || 'status'),
      detail: shortCheckDetail([s.description, s.target_url], state),
    });
  }
  const topState = String(combined.state || '').toLowerCase();
  if (topState === 'pending') unfinished = true;
  if (!statusEntries && (topState === 'failure' || topState === 'error')) {
    failed.push({
      name: 'status',
      detail: shortCheckDetail([combined.description, combined.target_url], topState),
    });
  }
  if (failed.length > 0) return failed;
  return unfinished ? null : [];
}

/** A check endpoint read that never throws and never turns a failure into "clean". */
async function checkJson(url, headers, fetchImpl) {
  try {
    const res = await fetchImpl(url, { headers });
    if (!res.ok) return { ok: false };
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { return { ok: false }; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false };
    return { ok: true, json };
  } catch {
    return { ok: false };
  }
}

/**
 * Ask GitHub about one pull request. Returns { state, mergedAt, number, url, headSha, baseRef,
 * conflicts, failedChecks }.
 * Throws when the URL is not a PR on the trusted host, or when GitHub will not answer — the
 * watcher logs that once and keeps waiting, because a token that expired is not a merged PR.
 * Check reads never fail the PR read: a missing head, any failed or malformed check request, or
 * unfinished/truncated check data leaves `failedChecks` null (unknown), which the watcher never
 * treats as clean.
 */
export async function prState(url, { token = null, host = 'github.com', fetchImpl = fetch } = {}) {
  const pr = parsePrUrl(url);
  if (!pr) throw new Error(`not a pull request URL: ${url}`);
  if (pr.host !== host) throw new Error(`${pr.host} is not the GitHub host this machine trusts (${host}); not asking it about ${url}`);
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'weawr' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(`${apiBase(host)}/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`, { headers });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!res.ok) {
    const e = new Error(`GitHub HTTP ${res.status} for ${url}: ${json?.message || text.slice(0, 120)}${res.status === 404 && !token ? ' (no GitHub token on this machine, so a private repository looks missing)' : ''}`);
    e.status = res.status;
    throw e;
  }
  const headSha = json?.head?.sha || null;
  let failedChecks = null;
  if (headSha) {
    const commits = `${apiBase(host)}/repos/${pr.owner}/${pr.repo}/commits/${headSha}`;
    const [runs, suites, status] = await Promise.all([
      checkJson(`${commits}/check-runs?per_page=100`, headers, fetchImpl),
      checkJson(`${commits}/check-suites?per_page=100`, headers, fetchImpl),
      checkJson(`${commits}/status?per_page=100`, headers, fetchImpl),
    ]);
    if (runs.ok && suites.ok && status.ok) failedChecks = failedChecksOf(runs.json, suites.json, status.json);
  }
  return {
    state: stateOf(json), mergedAt: json?.merged_at || null, number: pr.number, url,
    headSha, baseRef: json?.base?.ref || null, conflicts: conflictsOf(json), failedChecks,
  };
}

/**
 * What the watcher owes an open pull request this poll, given what it did last time.
 *
 * The implementer is told once per conflict, not once a minute: `run.conflictHead` is the head the
 * PR had when it was last told, so the same conflicts on the same commits are nothing new. A
 * different head that still conflicts is new — either the fix was pushed and something else landed
 * on top of it, or the fix did not take — and the implementer hears about it again. A PR that reads
 * clean again forgets the marker, so the next drift is a fresh episode.
 *
 * Returns 'nudge' (tell the implementer and remember this head), 'clear' (the conflicts are gone,
 * forget the marker), or null (nothing to do).
 */
export function conflictStep(run, pr) {
  if (!pr || pr.state !== 'open') return null;
  // GitHub recomputing after a push answers "unknown" for a poll or two. That is not the PR being
  // clean again: the marker stays, or the same conflicts would be announced twice.
  if (pr.conflicts === null) return null;
  const head = pr.headSha || 'unknown';
  if (!pr.conflicts) return run?.conflictHead ? 'clear' : null;
  return run?.conflictHead === head ? null : 'nudge';
}

/**
 * Keep one open pull request mergeable, as far as the watcher can: notice, and send the
 * implementer back to it. `run` is the watcher's record (mutated: `conflictHead`); the three
 * callbacks are herdr and the tracker.
 *
 *   lookupAgent()  → the agent, or null when herdr has no such agent; throws when herdr could not
 *                    be asked at all (a timeout, a restart). Those are different answers: null is
 *                    "the session is gone, tell a person", a throw is "ask again next poll".
 *   nudge()        → type the conflict message into the session; throws when it cannot be delivered
 *                    (a dialog is up), which is also "again next poll".
 *   tellPerson()   → the session is gone, so report the conflict to whoever is left.
 *
 * Returns what happened: 'cleared' | 'nudged' | 'told' | 'retry' | null. The marker is set only when
 * someone was actually told, so a poll that could not reach anyone tries again.
 */
export async function keepMergeable(run, pr, { lookupAgent, nudge, tellPerson, log = () => {} }) {
  const step = conflictStep(run, pr);
  const base = pr?.baseRef || 'its base';
  if (step === 'clear') {
    delete run.conflictHead;
    log(`${pr.url} is mergeable again`);
    return 'cleared';
  }
  if (step !== 'nudge') return null;
  const head = pr.headSha || 'unknown';
  let agent;
  try { agent = await lookupAgent(); }
  catch (e) {
    log(`${pr.url} conflicts with ${base} but herdr could not say whether the agent is still up (${e.message}); will try again`);
    return 'retry';
  }
  if (!agent) {
    run.conflictHead = head;
    log(`${pr.url} conflicts with ${base} and the agent is gone; nobody to send back to it`);
    await tellPerson();
    return 'told';
  }
  try { await nudge(); }
  catch (e) {
    log(`${pr.url} conflicts with ${base} but the agent could not be told yet (${e.message}); will try again`);
    return 'retry';
  }
  run.conflictHead = head;
  log(`${pr.url} conflicts with ${base}; asked the agent to bring the branch up to date`);
  return 'nudged';
}

/**
 * The message the watcher types into the implementer's session when its PR has drifted into
 * conflicts. Self-contained: the session may be hours past its brief, so it says what happened,
 * what the brief already asked for, and what not to do (rewrite history, or the result file).
 */
export function conflictPrompt({ prUrl, branch, baseRef, briefPath }) {
  const base = baseRef || '<base>';
  return `weawr: your pull request ${prUrl} now conflicts with ${baseRef || 'the base branch'} — something merged after you pushed, and GitHub reports it as not mergeable. `
    + `Your brief${briefPath ? ` (${briefPath})` : ''} says the PR is yours to keep mergeable until it is merged or closed. `
    + `Bring the branch up to date now: \`git fetch origin ${base}\` and \`git merge origin/${base}\` into \`${branch || 'your branch'}\` — a merge, never a rebase, never a force-push — `
    + `resolve every conflict so the change still does what the PR says, re-run the repository's checks, push, and say on the PR in one line what you merged in. `
    + `Do not rewrite the result file. Then stop again.`;
}

/**
 * What the watcher owes an open pull request with failing checks this poll, given what it did
 * last time. The marker is per head: the same failing head is told once, a new failing head is
 * news, and a known clean read forgets the marker. Unknown checks (`null` or missing) are null:
 * they must not clear a marker, or the same failure would be announced twice.
 */
export function checkStep(run, pr) {
  if (!pr || pr.state !== 'open') return null;
  if (pr.failedChecks === null || pr.failedChecks === undefined) return null;
  if (!Array.isArray(pr.failedChecks)) return null;
  if (pr.failedChecks.length === 0) return run?.failedChecksHead ? 'clear' : null;
  const head = pr.headSha || 'unknown';
  return run?.failedChecksHead === head ? null : 'nudge';
}

/**
 * Keep one open pull request's red checks moving, as far as the watcher can: notice, and send
 * the implementer back to fix them. `run` is the watcher's record (mutated: `failedChecksHead`);
 * the callbacks work like keepMergeable's. Returns 'cleared' | 'nudged' | 'told' | 'retry' | null.
 */
export async function keepChecks(run, pr, { lookupAgent, nudge, tellPerson, log = () => {} }) {
  const step = checkStep(run, pr);
  const names = (Array.isArray(pr?.failedChecks) ? pr.failedChecks : [])
    .map((c) => c?.name).filter(Boolean).join(', ') || 'required checks';
  if (step === 'clear') {
    delete run.failedChecksHead;
    log(`${pr.url} has no failing checks any more`);
    return 'cleared';
  }
  if (step !== 'nudge') return null;
  const head = pr.headSha || 'unknown';
  let agent;
  try { agent = await lookupAgent(); }
  catch (e) {
    log(`${pr.url} has failing checks (${names}) but herdr could not say whether the agent is still up (${e.message}); will try again`);
    return 'retry';
  }
  if (!agent) {
    run.failedChecksHead = head;
    log(`${pr.url} has failing checks (${names}) and the agent is gone; nobody to send back to them`);
    await tellPerson();
    return 'told';
  }
  try { await nudge(); }
  catch (e) {
    log(`${pr.url} has failing checks (${names}) but the agent could not be told yet (${e.message}); will try again`);
    return 'retry';
  }
  run.failedChecksHead = head;
  log(`${pr.url} has failing checks (${names}); asked the agent to fix them`);
  return 'nudged';
}

/**
 * The message the watcher types into the implementer's session when its PR has failing checks.
 * Self-contained: it names the checks and short details, says what to fix and push, and says not
 * to rewrite history or the result file.
 */
export function checkPrompt({ prUrl, branch, checks }) {
  const list = (Array.isArray(checks) ? checks : [])
    .map((c) => `${c?.name || 'check'}${c?.detail ? ` (${c.detail})` : ''}`)
    .join('; ') || 'required checks';
  return `weawr: required checks failed on your pull request ${prUrl}: ${list}. `
    + `Your brief says the PR is yours to keep green until it is merged or closed. `
    + `Fix the failures on \`${branch || 'your branch'}\` now, re-run the repository's checks, push to the same branch, and say on the PR in one line what fixed it. `
    + `Do not rewrite the result file (\`result.json\`). Then stop again.`;
}

/**
 * Merge one pull request, and only while its head is `sha`: GitHub refuses the merge (HTTP 409)
 * when the head has moved since the caller looked, which is exactly the check a verdict about one
 * commit needs. Repository protections (required reviews, checks) are enforced by GitHub too — a
 * 405 here is the branch protection saying no. Returns { merged, sha, message }.
 */
export async function mergePr(url, { token, host = 'github.com', method = 'squash', sha, fetchImpl = fetch } = {}) {
  const pr = parsePrUrl(url);
  if (!pr) throw new Error(`not a pull request URL: ${url}`);
  if (pr.host !== host) throw new Error(`${pr.host} is not the GitHub host this machine trusts (${host}); not merging ${url}`);
  if (!token) throw new Error('no GitHub token on this machine; a merge needs one');
  if (!sha) throw new Error('a merge names the head it approves; none given');
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'weawr', authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const res = await fetchImpl(`${apiBase(host)}/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/merge`, { method: 'PUT', headers, body: JSON.stringify({ merge_method: method, sha }) });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!res.ok) {
    const why = res.status === 409 ? 'the head moved since it was reviewed' : res.status === 405 ? 'GitHub refused it (branch protection, or not mergeable)' : `HTTP ${res.status}`;
    const e = new Error(`GitHub did not merge ${url}: ${why}${json?.message ? ` — ${json.message}` : ''}`);
    e.status = res.status;
    throw e;
  }
  return { merged: !!json?.merged, sha: json?.sha || sha, message: json?.message || '' };
}

/**
 * The pull request whose head is `branch` in `repo` ("owner/name"), or null. Every run has a
 * branch, so this finds the PR even when the run never recorded one (an older result, a PR
 * opened by hand, a result written after the watcher stopped reading it). Newest first, so a
 * reopened branch answers with its latest PR.
 */
export async function prForBranch({ repo, branch, token = null, host = 'github.com', fetchImpl = fetch }) {
  if (!repo || !branch) return null;
  const owner = repo.split('/')[0];
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'weawr' };
  if (token) headers.authorization = `Bearer ${token}`;
  const q = `head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&sort=created&direction=desc&per_page=1`;
  const res = await fetchImpl(`${apiBase(host)}/repos/${repo}/pulls?${q}`, { headers });
  const text = await res.text();
  if (!res.ok) { const e = new Error(`GitHub HTTP ${res.status} for ${repo} pulls?head=${branch}: ${text.slice(0, 120)}`); e.status = res.status; throw e; }
  let list = []; try { list = JSON.parse(text); } catch { /* not json */ }
  const pr = Array.isArray(list) ? list[0] : null;
  return pr ? { url: pr.html_url, number: pr.number, state: stateOf(pr), mergedAt: pr.merged_at || null } : null;
}
