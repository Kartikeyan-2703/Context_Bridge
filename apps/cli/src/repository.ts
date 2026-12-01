import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { redactSensitiveText } from "@context-bridge/shared";

const execFileAsync = promisify(execFile);

const BLOCKED_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  "secrets",
  "secret",
  "credentials",
  "credential",
  "private"
]);

const SENSITIVE_EXACT_FILENAMES = new Set([
  ".env",
  ".envrc",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".htpasswd"
]);

const SENSITIVE_EXTENSION_REGEX = /\.(?:pem|key|p12|pfx|jks|keystore|sqlite|sqlite3|db)$/i;
const SSH_PRIVATE_KEY_REGEX = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:$|[._-])/i;
const SENSITIVE_CONFIG_NAME_REGEX =
  /(?:^|[._-])(?:credential|credentials|secret|secrets|service[-_]?account|kubeconfig|private[-_]?key)(?:$|[._-])/i;

const DIFF_BATCH_MAX_CHARS = 16_000;

export interface GitInspection {
  root: string;
  branch: string | undefined;
  commit: string | undefined;
  dirty: boolean;
  files: Array<{ path: string; changeType: "added" | "modified" | "deleted" | "renamed" | "unknown" }>;
  status: string;
  warnings?: string[];
}

export function isSensitivePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) return false;

  for (const segment of segments) {
    if (BLOCKED_SEGMENTS.has(segment.toLowerCase())) return true;
  }

  const fileName = segments[segments.length - 1]!.toLowerCase();
  if (SENSITIVE_EXACT_FILENAMES.has(fileName) || fileName.startsWith(".env.")) return true;
  if (SENSITIVE_EXTENSION_REGEX.test(fileName)) return true;
  if (SSH_PRIVATE_KEY_REGEX.test(fileName) && !fileName.endsWith(".pub")) return true;
  if (SENSITIVE_CONFIG_NAME_REGEX.test(fileName)) return true;

  return false;
}

async function git(repo: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", repo, ...args], {
    windowsHide: true,
    maxBuffer: 1_000_000,
    encoding: "utf8"
  });
  return result.stdout;
}

interface ParsedStatusEntry {
  line: string;
  file: GitInspection["files"][number];
  sensitive: boolean;
}

export function parsePorcelainZStatus(rawStatus: string): ParsedStatusEntry[] {
  const tokens = rawStatus.split("\0");
  const entries: ParsedStatusEntry[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (!entry || entry.length < 4 || entry[2] !== " ") continue;

    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;

    let originalPath: string | undefined;
    if (code.includes("R") || code.includes("C")) {
      originalPath = tokens[index + 1];
      index += 1;
    }

    const changeType: GitInspection["files"][number]["changeType"] = code.includes("R")
      ? "renamed"
      : code.includes("?") || code.includes("A") || code.includes("C")
        ? "added"
        : code.includes("D")
          ? "deleted"
          : code.trim()
            ? "modified"
            : "unknown";

    const line = originalPath !== undefined ? `${code} ${originalPath} -> ${path}` : `${code} ${path}`;
    const sensitive = isSensitivePath(path) || (originalPath !== undefined && isSensitivePath(originalPath));
    entries.push({ line, file: { path, changeType }, sensitive });
  }

  return entries;
}

export async function inspectRepository(repositoryPath = process.cwd()): Promise<GitInspection> {
  const requested = resolve(repositoryPath);
  const root = (await git(requested, ["rev-parse", "--show-toplevel"])).trim();
  const [branchResult, commitResult, status] = await Promise.allSettled([
    git(root, ["branch", "--show-current"]),
    git(root, ["rev-parse", "--verify", "HEAD"]),
    git(root, ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"])
  ]);
  const branch = branchResult.status === "fulfilled" ? branchResult.value.trim() || undefined : undefined;
  const commit = commitResult.status === "fulfilled" ? commitResult.value.trim() || undefined : undefined;
  const rawStatus = status.status === "fulfilled" ? status.value : "";
  const statusEntries = parsePorcelainZStatus(rawStatus);
  const safeEntries = statusEntries.filter(({ sensitive }) => !sensitive);
  const warnings = commit === undefined
    ? ["Repository has no commits yet (HEAD is unborn); commit hash and commit history are unavailable."]
    : undefined;

  return {
    root,
    branch,
    commit,
    dirty: statusEntries.length > 0,
    files: safeEntries.map(({ file }) => file),
    status: redactSensitiveText(safeEntries.map(({ line }) => line).join("\n")),
    ...(warnings ? { warnings } : {})
  };
}

function batchPaths(paths: readonly string[], maxChars = DIFF_BATCH_MAX_CHARS): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentChars = 0;

  for (const path of paths) {
    if (current.length > 0 && currentChars + path.length + 1 > maxChars) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(path);
    currentChars += path.length + 1;
  }

  if (current.length > 0) batches.push(current);
  return batches;
}

export async function collectGitDiff(
  repositoryPath: string,
  maxBytes: number,
  batchMaxChars = DIFF_BATCH_MAX_CHARS
): Promise<string> {
  const inspection = await inspectRepository(repositoryPath);
  const eligible = inspection.files.map((file) => file.path).filter((path) => !isSensitivePath(path));
  if (eligible.length === 0) return "";

  const diffBases = inspection.commit
    ? [["-c", "core.quotePath=false", "diff", "--no-ext-diff", "HEAD", "--"]]
    : [
        ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--cached", "--"],
        ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--", ]
      ];

  let combined = "";
  let combinedBytes = 0;

  for (const batch of batchPaths(eligible, batchMaxChars)) {
    for (const baseDiffArgs of diffBases) {
      const chunk = await git(inspection.root, [...baseDiffArgs, ...batch]);
      if (!chunk) continue;
      const redactedChunk = redactSensitiveText(chunk);
      combined += redactedChunk;
      combinedBytes += Buffer.byteLength(redactedChunk, "utf8");
      if (combinedBytes >= maxBytes) break;
    }
    if (combinedBytes >= maxBytes) break;
  }

  return truncateUtf8(redactSensitiveText(combined), maxBytes);
}

/** Applies the CLI byte limit without splitting a UTF-8 character. */
export function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = "";
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}
