import { HttpError, requestJson, type FetchLike } from "./http.ts";

/** An open SonarQube issue, reduced to what Night Medic needs. */
export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly message: string;
  /** Path inside the repository, or undefined for a project-level issue. */
  readonly file?: string;
  readonly line?: number;
  readonly component: string;
  /** Every component named by the issue's secondary locations. */
  readonly flowComponents: readonly string[];
  readonly status?: string;
  readonly resolution?: string;
}

interface RawIssue {
  key: string;
  rule: string;
  severity?: string;
  message?: string;
  component: string;
  line?: number;
  status?: string;
  resolution?: string;
  flows?: { locations?: { component?: string }[] }[];
}

interface SearchResponse {
  total?: number;
  paging?: { total?: number };
  issues: RawIssue[];
}

export type QualityGateStatus = "OK" | "ERROR" | "WARN" | "NONE" | "PENDING";

export interface SonarApi {
  searchOpenIssues(): Promise<SonarIssue[]>;
  getIssue(key: string): Promise<SonarIssue | undefined>;
  qualityGate(pullRequest: number): Promise<QualityGateStatus>;
}

/** `org_project:frontend/src/a.ts` -> `frontend/src/a.ts`. A component with no path part is the project itself. */
export function componentPath(component: string): string | undefined {
  const index = component.indexOf(":");
  const path = index === -1 ? "" : component.slice(index + 1);
  return path || undefined;
}

export function toSonarIssue(raw: RawIssue): SonarIssue {
  const file = componentPath(raw.component);
  return {
    key: raw.key,
    rule: raw.rule,
    severity: (raw.severity ?? "").toUpperCase(),
    message: raw.message ?? "",
    component: raw.component,
    flowComponents: (raw.flows ?? []).flatMap((flow) => (flow.locations ?? []).flatMap((location) => (location.component ? [location.component] : []))),
    ...(file ? { file } : {}),
    ...(raw.line !== undefined ? { line: raw.line } : {}),
    ...(raw.status ? { status: raw.status } : {}),
    ...(raw.resolution ? { resolution: raw.resolution } : {})
  };
}

const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** SonarQube Cloud Web API client. Basic auth: the token is the user name and the password is empty. */
export class SonarClient implements SonarApi {
  readonly #auth: string;
  readonly #projectKey: string;
  readonly #fetch: FetchLike;
  readonly #baseUrl: string;

  constructor(token: string, projectKey: string, fetchImpl: FetchLike = fetch, baseUrl = "https://sonarcloud.io") {
    this.#auth = `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
    this.#projectKey = projectKey;
    this.#fetch = fetchImpl;
    this.#baseUrl = baseUrl;
  }

  #get<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = `${this.#baseUrl}${path}?${new URLSearchParams(params).toString()}`;
    return requestJson<T>(this.#fetch, { service: "SonarQube", url, headers: { Authorization: this.#auth, Accept: "application/json" } });
  }

  async searchOpenIssues(): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const response = await this.#get<SearchResponse>("/api/issues/search", {
        componentKeys: this.#projectKey,
        resolved: "false",
        ps: String(PAGE_SIZE),
        p: String(page)
      });
      issues.push(...response.issues.map(toSonarIssue));
      const total = response.paging?.total ?? response.total ?? 0;
      if (page * PAGE_SIZE >= total || response.issues.length === 0) break;
    }
    return issues;
  }

  async getIssue(key: string): Promise<SonarIssue | undefined> {
    const response = await this.#get<SearchResponse>("/api/issues/search", { issues: key, additionalFields: "_all" });
    const raw = response.issues.find((issue) => issue.key === key);
    return raw ? toSonarIssue(raw) : undefined;
  }

  async qualityGate(pullRequest: number): Promise<QualityGateStatus> {
    try {
      const response = await this.#get<{ projectStatus?: { status?: string } }>("/api/qualitygates/project_status", {
        projectKey: this.#projectKey,
        pullRequest: String(pullRequest)
      });
      const status = response.projectStatus?.status;
      return status === "OK" || status === "ERROR" || status === "WARN" || status === "NONE" ? status : "PENDING";
    } catch (error) {
      // Until SonarQube has analysed the pull request it answers 404.
      if (error instanceof HttpError && error.status === 404) return "PENDING";
      throw error;
    }
  }
}

/** True once SonarQube no longer reports the issue as open. */
export const isClosedInSonar = (issue: SonarIssue | undefined): boolean =>
  issue !== undefined && (issue.status === "CLOSED" || issue.status === "RESOLVED" || issue.resolution === "FIXED");
