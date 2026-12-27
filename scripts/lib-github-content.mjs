import fs from "node:fs";
import path from "node:path";

const githubApi = "https://api.github.com";
const retryableHttpStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);

function retryAfterDelay(value, now = Date.now()) {
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

export async function fetchWithRetry(url, fetchOptions = {}, retryOptions = {}) {
  const {
    attempts = 3,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
    onRetry,
  } = retryOptions;

  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error("fetchWithRetry attempts must be a positive integer");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("fetchWithRetry requires a fetch implementation");
  }

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, fetchOptions);
      const retryable = retryableHttpStatuses.has(response.status);
      if (!retryable || attempt === attempts) return response;

      const retryAfterMs = retryAfterDelay(response.headers.get("retry-after"));
      const delayMs = Math.min(
        maxDelayMs,
        retryAfterMs ?? baseDelayMs * (2 ** (attempt - 1)),
      );
      await response.body?.cancel();
      onRetry?.({
        attempt,
        attempts,
        delayMs,
        status: response.status,
        statusText: response.statusText,
      });
      await sleepImpl(delayMs);
    } catch (error) {
      if (attempt === attempts) throw error;

      const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      onRetry?.({ attempt, attempts, delayMs, error });
      await sleepImpl(delayMs);
    }
  }

  throw new Error("fetchWithRetry exhausted its attempts");
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function appFile(root, appId) {
  return path.join(root, "apps", `${appId}.json`);
}

export function normalizeRegistryKind(value = "app") {
  const kind = value || "app";
  if (!["app", "nexus-plugin"].includes(kind)) {
    throw new Error(`Unsupported kind "${kind}"; expected app or nexus-plugin`);
  }
  return kind;
}

export function registryDirectory(root, kind = "app") {
  return path.join(root, normalizeRegistryKind(kind) === "nexus-plugin" ? "plugins-nexus" : "apps");
}

export function registryFile(root, entryId, kind = "app") {
  return path.join(registryDirectory(root, kind), `${entryId}.json`);
}

export function artifactsFor(entry) {
  return entry.artifact ? [entry.artifact] : entry.artifacts || [];
}

export function releasesForRegistryKind(releases, kind = "app") {
  if (normalizeRegistryKind(kind) === "app") return releases;
  return (releases || []).map(({ version, date, notes }) => ({
    version: nexusPluginVersion(version),
    date,
    notes: notes || "",
  }));
}

function nexusPluginVersion(version) {
  const value = String(version || "");
  const semanticSuffix = /(?:^|[-_/])v?(\d+(?:\.\d+)+(?:[-+][0-9a-z.-]+)?)$/i.exec(value);
  return semanticSuffix?.[1] || value.replace(/^v/i, "") || null;
}

export function parseArgs(argv, usage) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (!value.startsWith("--")) {
      args._.push(value);
      continue;
    }
    const key = value.replace(/^--/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (["dryRun", "noReleases", "noScreenshots", "preserveArtifacts"].includes(key)) {
      args[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) throw new Error(`Missing value for ${value}\n\n${usage}`);
    args[key] = next;
    i += 1;
  }
  return args;
}

export function slugify(value, fallback = "app") {
  return String(value || fallback)
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || fallback;
}

export function normalizeRepo(repo) {
  if (!repo) return null;
  const github = /^https:\/\/github\.com\/([^/]+)\/([^/#?]+)/i.exec(repo);
  if (github) return `${github[1]}/${github[2].replace(/\.git$/i, "")}`;
  return repo.replace(/^github:/i, "").replace(/\.git$/i, "");
}

export function repoFromUrl(url) {
  if (!url) return null;
  const github = /^https:\/\/github\.com\/([^/]+)\/([^/#?]+)/i.exec(url);
  if (github) return `${github[1]}/${github[2].replace(/\.git$/i, "")}`;
  const raw = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)/i.exec(url);
  if (raw) return `${raw[1]}/${raw[2].replace(/\.git$/i, "")}`;
  return null;
}

export function inferRepo(app) {
  return normalizeRepo(app.listingSource?.repo) ||
    repoFromUrl(app.sourceUrl) ||
    repoFromUrl(artifactsFor(app)[0]?.url);
}

export async function fetchJson(url, label = url, token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "RokidBrew-Registry",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token && url.startsWith(githubApi)) headers.Authorization = `Bearer ${token}`;
  const response = await fetchWithRetry(url, { headers });
  if (!response.ok) throw new Error(`Failed to fetch ${label}: ${response.status} ${response.statusText}`);
  return response.json();
}

export async function fetchText(url, label = url, token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN) {
  const headers = { Accept: "text/plain,*/*", "User-Agent": "RokidBrew-Registry" };
  if (token && url.startsWith(githubApi)) headers.Authorization = `Bearer ${token}`;
  const response = await fetchWithRetry(url, { headers });
  if (!response.ok) throw new Error(`Failed to fetch ${label}: ${response.status} ${response.statusText}`);
  return response.text();
}

export async function fetchBytes(url, label = url) {
  const response = await fetchWithRetry(url, { headers: { "User-Agent": "RokidBrew-Registry" } });
  if (!response.ok) throw new Error(`Failed to fetch ${label}: ${response.status} ${response.statusText}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function repoInfo(repo) {
  return fetchJson(`${githubApi}/repos/${repo}`, repo);
}

export async function readmeText({ repo, ref, readmePath, readmeUrl }) {
  if (readmeUrl) return fetchText(readmeUrl, readmeUrl);
  const info = await repoInfo(repo);
  const branch = ref || info.default_branch || "main";
  const file = readmePath || "README.md";
  const url = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${file}`;
  return fetchText(url, `${repo}/${file}@${branch}`);
}

export async function githubReleases(repo, limit = 5) {
  const perPage = Math.min(Math.max(Number.parseInt(limit, 10) || 5, 1), 20);
  const releases = await fetchJson(`${githubApi}/repos/${repo}/releases?per_page=${perPage}`, `${repo} releases`);
  return Array.isArray(releases) ? releases.slice(0, perPage) : [];
}

export function cleanMarkdown(markdown) {
  return String(markdown || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\[(?:!\[[^\]]*]\([^)]+\))]\([^)]+\)/g, "")
    .replace(/!\[[^\]]*]\([^)]+\)/g, "")
    .replace(/^\s*\[[^\]]+]\([^)]+\)\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function stripMarkdown(markdown) {
  return cleanMarkdown(markdown)
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/[*_>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function firstParagraph(markdown, maxLength = 360) {
  const paragraph = cleanMarkdown(markdown)
    .split(/\n\s*\n/)
    .map(stripMarkdown)
    .find((block) => block.length > 20) || "";
  return paragraph.slice(0, maxLength).trim();
}

export function bulletChanges(markdown, maxItems = 8) {
  const lines = cleanMarkdown(markdown)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const bullets = lines
    .map((line) => /^[-*+]\s+(.+)$/.exec(line) || /^\d+[.)]\s+(.+)$/.exec(line))
    .filter(Boolean)
    .map((match) => stripMarkdown(match[1]))
    .filter((line) => line.length > 0 && line.length <= 180)
    .filter((line) => !/\.apk(?:\s|$)/i.test(line));
  return [...new Set(bullets)].slice(0, maxItems);
}

export function releaseToRegistry(release) {
  const body = cleanMarkdown(release.body || "");
  return {
    version: String(release.tag_name || "").replace(/^v/i, "") || null,
    date: release.published_at || release.created_at || null,
    sourceReleaseUrl: release.html_url || null,
    notes: body || null,
    changes: bulletChanges(body, 8),
  };
}

export function pickStoreFields(app, generated) {
  const out = { ...app };
  if (generated.summary) out.summary = String(generated.summary).trim().slice(0, 180);
  if (generated.description) out.description = String(generated.description).trim().slice(0, 700);
  if (generated.listing?.descriptionMarkdown) {
    out.listing = {
      ...(out.listing || {}),
      descriptionMarkdown: String(generated.listing.descriptionMarkdown).trim().slice(0, 8000),
    };
  }
  if (Array.isArray(generated.releases)) {
    out.releases = generated.releases.slice(0, 8).map((release) => ({
      version: release.version ? String(release.version).trim().replace(/^v/i, "") : null,
      date: release.date || null,
      sourceReleaseUrl: release.sourceReleaseUrl || null,
      notes: release.notes ? String(release.notes).trim() : null,
      changes: Array.isArray(release.changes)
        ? release.changes.map((item) => String(item).trim()).filter(Boolean).slice(0, 8)
        : [],
    }));
  }
  return out;
}

export function githubRepoUrl(repo) {
  return `https://github.com/${repo}`;
}

export function rawGithubUrl(repo, ref, filePath) {
  return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${filePath}`;
}

export function versionFromName(value) {
  if (!value) return null;
  // Drop the extension and build type so "App-v6.4-release.apk" is 6.4.
  const name = value.replace(/(?:[-_.](?:release|debug|signed|unsigned))*\.apk$/i, "");
  const match = name.match(/(?:^|[_\-.])v?(\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.-]+)?)(?=[_\-.]|$)/i);
  return match?.[1] || null;
}
