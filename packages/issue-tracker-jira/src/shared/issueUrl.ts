import { IssueTrackerKind } from "@t3tools/contracts";

export const JIRA_KIND = IssueTrackerKind.make("jira");
export const JIRA_CLOUD_DOMAIN = "atlassian.net";

function isJiraCloudUrl(url: URL) {
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/u.test(url.hostname)
  );
}

export function jiraSiteOrigin(site: string): string | null {
  const trimmed = site.trim();
  const named = /^[a-z0-9-]+$/iu.test(trimmed) ? `${trimmed}.${JIRA_CLOUD_DOMAIN}` : trimmed;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//iu.test(named) ? named : `https://${named}`);
  return url !== null && isJiraCloudUrl(url) ? url.origin : null;
}

export function parseJiraIssueUrl(url: URL, site?: string) {
  if (!isJiraCloudUrl(url) || (site !== undefined && url.origin !== site)) return null;
  const match = /^\/browse\/(([A-Z][A-Z0-9_]*)-[1-9][0-9]*)\/?$/u.exec(url.pathname);
  const key = match?.[1];
  const scope = match?.[2];
  return key === undefined || scope === undefined
    ? null
    : { host: url.hostname, workspace: url.hostname, scope, key };
}
