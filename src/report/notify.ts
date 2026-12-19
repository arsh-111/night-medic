import { basename } from "node:path";
import type { FetchLike } from "../clients/http.ts";

/** Where the morning report can be read: `<REPORT_URL_BASE>/<file>` when that is set, else the local path. */
export function reportLink(path: string, urlBase?: string): string {
  if (!urlBase) return path;
  let base = urlBase.trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return `${base}/${encodeURIComponent(basename(path))}`;
}

export function discordMessage(topLine: string, link: string): string {
  return `${topLine}\nMorning report: ${link}`;
}

/**
 * Posts one message to a Discord webhook. The webhook URL holds a token, so an error names only the HTTP status, never
 * the URL.
 */
export async function postToDiscord(webhookUrl: string, content: string, fetchImpl: FetchLike = fetch): Promise<void> {
  const response = await fetchImpl(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error(`Discord webhook answered HTTP ${response.status}`);
}
