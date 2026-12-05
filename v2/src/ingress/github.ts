import { App } from '@octokit/app';
import { throttling } from '@octokit/plugin-throttling';
import { Octokit } from '@octokit/rest';
import { log as baseLog } from '../log.ts';
import { metrics } from '../metrics.ts';

/** Octokit that backs off on primary and secondary rate limits instead of failing the review. */
const throttle = {
  onRateLimit: (retryAfter: number, options: { method: string; url: string }, _octokit: unknown, retryCount: number) => {
    metrics.deferred.inc({ repo: 'github', reason: 'rate_limit' });
    baseLog.warn({ retryAfter, method: options.method, url: options.url, retryCount }, 'GitHub rate limit; backing off');
    return retryCount < 3;
  },
  onSecondaryRateLimit: (retryAfter: number, options: { method: string; url: string }, _octokit: unknown, retryCount: number) => {
    metrics.deferred.inc({ repo: 'github', reason: 'secondary_rate_limit' });
    baseLog.warn({ retryAfter, method: options.method, url: options.url, retryCount }, 'GitHub secondary rate limit; backing off');
    return retryCount < 3;
  },
};
const ThrottledOctokit = Octokit.plugin(throttling).defaults({ throttle });
import { isAllowedRepo, laneFor, type Config } from '../config.ts';
import { OctokitGitHub } from '../publisher/github.ts';
import type { Store } from '../queue/store.ts';
import type { ReviewRequest } from '../types.ts';
import type { Logger } from '../log.ts';

/** Where GitHub credentials come from. The engine never posts as a person in production. */
export interface GitHubAuth {
  mode: 'app' | 'token';
  octokitFor(repo: string): Promise<Octokit>;
  /** Short-lived token for git over HTTPS to this repository. */
  gitTokenFor(repo: string): Promise<string>;
  botLogin(): Promise<string | null>;
  installationIdFor(repo: string): Promise<number | null>;
}

export function githubAuthFromEnv(config: Config, env = process.env): GitHubAuth {
  const pem = env[config.github.privateKeyEnv];
  if (config.github.appId && pem) {
    const app = new App({ appId: config.github.appId, privateKey: pem, Octokit: ThrottledOctokit as unknown as typeof Octokit });
    const installations = new Map<string, number>();
    const resolveInstallation = async (repo: string): Promise<number> => {
      const hit = installations.get(repo);
      if (hit) return hit;
      const [owner, name] = repo.split('/') as [string, string];
      const { data } = await app.octokit.rest.apps.getRepoInstallation({ owner, repo: name });
      installations.set(repo, data.id);
      return data.id;
    };
    let slug: string | null = null;
    return {
      mode: 'app',
      octokitFor: async (repo) => (await app.getInstallationOctokit(await resolveInstallation(repo))) as unknown as Octokit,
      gitTokenFor: async (repo) => {
        const id = await resolveInstallation(repo);
        const { data } = await app.octokit.rest.apps.createInstallationAccessToken({ installation_id: id, repositories: [repo.split('/')[1]!], permissions: { contents: 'read' } });
        return data.token;
      },
      botLogin: async () => {
        if (slug) return slug;
        const { data } = await app.octokit.rest.apps.getAuthenticated();
        slug = data ? `${data.slug}[bot]` : null;
        return slug;
      },
      installationIdFor: resolveInstallation,
    };
  }
  const token = env[config.github.tokenEnv];
  if (!token) throw new Error(`No GitHub credentials: set ${config.github.privateKeyEnv} with github.appId, or ${config.github.tokenEnv} for token mode.`);
  const octokit = new ThrottledOctokit({ auth: token }) as unknown as Octokit;
  let login: string | null = null;
  return {
    mode: 'token',
    octokitFor: async () => octokit,
    gitTokenFor: async () => token,
    botLogin: async () => { if (login) return login; const { data } = await octokit.users.getAuthenticated(); login = data.login; return login; },
    installationIdFor: async () => null,
  };
}

export function parsePullUrl(url: string): { repo: string; number: number } {
  const m = url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/);
  if (!m) throw new Error('Expected a GitHub pull request URL.');
  return { repo: m[1]!, number: Number(m[2]) };
}

/**
 * The reserved lane of a PR, from the paths it changes. Null with no lanes configured, with no match, and when
 * GitHub cannot list the files: the PR then waits for a shared slot, which is slower but never wrong.
 */
export async function pullLane(config: Pick<Config, 'workers'>, github: Pick<OctokitGitHub, 'changedPaths'>, repo: string, number: number, log: Logger): Promise<string | null> {
  if (!config.workers.lanes.length) return null;
  try {
    return laneFor(config, (await github.changedPaths(repo, number)) ?? []);
  } catch (error) {
    log.warn({ err: error, repo, number }, 'could not list the changed files; the PR gets no reserved lane');
    return null;
  }
}

/**
 * Polling ingress: works behind NAT with no inbound URL, which is the fleet-Mac default. Webhooks are an
 * optional accelerator; both feed the same queue, so running both is harmless.
 */
export async function pollRepository(auth: GitHubAuth, store: Store, repo: string, log: Logger, config?: Pick<Config, 'github' | 'workers'>): Promise<number> {
  if (config && !isAllowedRepo(config, repo)) { log.warn({ repo }, 'refusing to poll a repository outside the allowlist'); return 0; }
  const octokit = await auth.octokitFor(repo);
  const [owner, name] = repo.split('/') as [string, string];
  const cursorKey = `poll:${repo}`;
  const since = store.cursor(cursorKey) ?? new Date(Date.now() - 60 * 60_000).toISOString();
  const pulls = await octokit.paginate(octokit.pulls.list, { owner, repo: name, state: 'open', sort: 'updated', direction: 'desc', per_page: 100 }, (response, done) => {
    if (response.data.some((p) => p.updated_at <= since)) done();
    return response.data;
  });
  let newest = since;
  let queued = 0;
  for (const p of pulls) {
    if (p.updated_at <= since) continue;
    if (p.updated_at > newest) newest = p.updated_at;
    if (p.draft || p.user?.type === 'Bot') continue;
    // Listing the files costs a request, so the lane is worked out once per commit: only for a commit with no job yet.
    const lane = config && !store.hasJob(repo, p.number, p.head.sha) ? await pullLane(config, new OctokitGitHub(octokit, null), repo, p.number, log) : null;
    const request: ReviewRequest = {
      repo, number: p.number, headSha: p.head.sha, baseSha: p.base.sha, baseRef: p.base.ref, trigger: 'poll', lane,
      installationId: (await auth.installationIdFor(repo)) ?? undefined, receivedAt: new Date().toISOString(),
    };
    const { created } = store.enqueue(request);
    if (created) { queued++; log.info({ repo, number: p.number, head: p.head.sha, lane }, 'queued from poll'); }
  }
  store.setCursor(cursorKey, newest);
  return queued;
}
