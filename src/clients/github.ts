import { requestJson, type FetchLike } from "./http.ts";

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly nodeId: string;
  readonly state: "open" | "closed";
  readonly draft: boolean;
  readonly merged: boolean;
  readonly headSha: string;
}

export interface NewPullRequest {
  readonly title: string;
  readonly head: string;
  readonly base: string;
  readonly body: string;
  readonly draft: boolean;
}

export interface GitHubApi {
  findPullRequestForBranch(branch: string): Promise<PullRequest | undefined>;
  createPullRequest(pr: NewPullRequest): Promise<PullRequest>;
  getPullRequest(number: number): Promise<PullRequest>;
  addLabels(number: number, labels: readonly string[]): Promise<void>;
  markReadyForReview(pr: PullRequest): Promise<void>;
  comment(number: number, body: string): Promise<void>;
}

interface RawPull {
  number: number;
  html_url: string;
  node_id: string;
  state: "open" | "closed";
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  head: { sha: string };
}

const toPullRequest = (raw: RawPull): PullRequest => ({
  number: raw.number,
  url: raw.html_url,
  nodeId: raw.node_id,
  state: raw.state,
  draft: raw.draft ?? false,
  merged: raw.merged ?? Boolean(raw.merged_at),
  headSha: raw.head.sha
});

/** GitHub REST client, plus the one GraphQL mutation REST lacks (marking a draft ready for review). */
export class GitHubClient implements GitHubApi {
  readonly #token: string;
  readonly #owner: string;
  readonly #repo: string;
  readonly #fetch: FetchLike;
  readonly #baseUrl: string;

  constructor(token: string, repo: string, fetchImpl: FetchLike = fetch, baseUrl = "https://api.github.com") {
    const [owner, name] = repo.split("/") as [string, string];
    this.#token = token;
    this.#owner = owner;
    this.#repo = name;
    this.#fetch = fetchImpl;
    this.#baseUrl = baseUrl;
  }

  #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return requestJson<T>(this.#fetch, {
      service: "GitHub",
      method,
      url: `${this.#baseUrl}${path}`,
      headers: {
        Authorization: `Bearer ${this.#token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "night-medic"
      },
      body
    });
  }

  #repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.#owner)}/${encodeURIComponent(this.#repo)}${suffix}`;
  }

  async findPullRequestForBranch(branch: string): Promise<PullRequest | undefined> {
    const query = new URLSearchParams({ head: `${this.#owner}:${branch}`, state: "all", per_page: "10" });
    const pulls = await this.#request<RawPull[]>("GET", this.#repoPath(`/pulls?${query.toString()}`));
    const open = pulls.find((pull) => pull.state === "open") ?? pulls[0];
    return open ? toPullRequest(open) : undefined;
  }

  async createPullRequest(pr: NewPullRequest): Promise<PullRequest> {
    return toPullRequest(await this.#request<RawPull>("POST", this.#repoPath("/pulls"), pr));
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    return toPullRequest(await this.#request<RawPull>("GET", this.#repoPath(`/pulls/${number}`)));
  }

  async addLabels(number: number, labels: readonly string[]): Promise<void> {
    await this.#request("POST", this.#repoPath(`/issues/${number}/labels`), { labels });
  }

  async comment(number: number, body: string): Promise<void> {
    await this.#request("POST", this.#repoPath(`/issues/${number}/comments`), { body });
  }

  async markReadyForReview(pr: PullRequest): Promise<void> {
    if (!pr.draft) return;
    const result = await this.#request<{ errors?: { message: string }[] }>("POST", "/graphql", {
      query: "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }",
      variables: { id: pr.nodeId }
    });
    if (result.errors?.length) throw new Error(`GitHub GraphQL markPullRequestReadyForReview failed: ${result.errors.map((e) => e.message).join("; ")}`);
  }
}
