export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** An HTTP failure. The message names the service, method, path and status only: never headers, so never a token. */
export class HttpError extends Error {
  override readonly name = "HttpError";
  readonly status: number;
  readonly body: string;

  constructor(service: string, method: string, url: string, status: number, body: string) {
    super(`${service} ${method} ${new URL(url).pathname} failed with HTTP ${status}: ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

export interface JsonRequest {
  readonly service: string;
  readonly method?: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

/** Sends a request and parses JSON. Network errors and non-2xx answers throw; 204 returns undefined. */
export async function requestJson<T>(fetchImpl: FetchLike, request: JsonRequest): Promise<T> {
  const method = request.method ?? "GET";
  const response = await fetchImpl(request.url, {
    method,
    headers: { ...request.headers, ...(request.body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    signal: AbortSignal.timeout(request.timeoutMs ?? 30_000)
  });
  const text = await response.text();
  if (!response.ok) throw new HttpError(request.service, method, request.url, response.status, text);
  return (text ? JSON.parse(text) : undefined) as T;
}
