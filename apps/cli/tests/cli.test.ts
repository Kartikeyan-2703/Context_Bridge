import { describe, expect, it } from "vitest";
import { formatValidationErrors, writeHandoffArtifacts } from "../src/artifacts.js";
import { parseCliArgs, runCli } from "../src/cli.js";
import {
  collectGitDiff,
  inspectRepository,
  isSensitivePath,
  parsePorcelainZStatus,
  truncateUtf8
} from "../src/repository.js";
import { sampleHandoff } from "../../../packages/shared/tests/fixtures.js";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function git(directory: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", directory, ...args]);
}

async function runCliBuffered(argv: string[], cwd?: string) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(argv, {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    ...(cwd === undefined ? {} : { cwd })
  });
  return { exitCode, stdout, stderr };
}

describe("CLI safety helpers", () => {
  it("formats validation failures", () => expect(formatValidationErrors({}).length).toBeGreaterThan(0));

  it("filters sensitive paths across POSIX and Windows separators without false positives", () => {
    const sensitive = [
      ".env",
      "apps/api/.env.local",
      "apps\\api\\.env.production",
      "certs/server.pem",
      "keys/tls.key",
      "certs/app.p12",
      "certs/app.pfx",
      ".ssh/id_rsa",
      "keys/id_ed25519",
      ".ssh/config",
      ".aws/credentials",
      "C:\\repo\\.aws\\config",
      ".npmrc",
      "packages/web/.npmrc",
      "data/inbox.sqlite",
      "data/app.db",
      "secrets/production.json",
      "config/credentials.json",
      "gcp-service-account.json",
      "dist/index.js",
      "node_modules/pkg/index.js"
    ];
    for (const path of sensitive) {
      expect(isSensitivePath(path), `expected sensitive: ${path}`).toBe(true);
    }

    const allowed = [
      "src/index.ts",
      "src/distribution.ts",
      "src/distributed/lock.ts",
      "src/keyboard.ts",
      "src/privateField.ts",
      "src/secretary.ts",
      "docs/architecture.md",
      "keys/id_ed25519.pub"
    ];
    for (const path of allowed) {
      expect(isSensitivePath(path), `expected allowed: ${path}`).toBe(false);
    }
  });

  it("does not overwrite generated artifacts by default", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-bridge-"));
    try {
      await writeHandoffArtifacts(directory, sampleHandoff);
      await expect(writeHandoffArtifacts(directory, sampleHandoff)).rejects.toThrow("Refusing to overwrite");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("includes staged changes when collecting a diff", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-bridge-git-"));
    try {
      await git(directory, "init", "--quiet");
      await git(directory, "config", "user.email", "test@example.invalid");
      await git(directory, "config", "user.name", "Context Bridge test");
      await writeFile(join(directory, "tracked.txt"), "first version\n", "utf8");
      await git(directory, "add", "tracked.txt");
      await git(directory, "commit", "--quiet", "-m", "initial");
      await writeFile(join(directory, "tracked.txt"), "staged version\n", "utf8");
      await git(directory, "add", "tracked.txt");

      await expect(collectGitDiff(directory, 10_000)).resolves.toContain("staged version");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("parses NUL-delimited Git status entries with spaces, Unicode, quotes, and renames/copies", async () => {
    const rawZ =
      'M  "quoted" name.txt\0' +
      "R  new dir/renamed file.txt\0old dir/original file.txt\0" +
      "C  copied/café.txt\0source/secret.key\0" +
      "?? notes/café résumé.md\0";
    const parsed = parsePorcelainZStatus(rawZ);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toMatchObject({ file: { path: '"quoted" name.txt', changeType: "modified" }, sensitive: false });
    expect(parsed[1]).toMatchObject({ file: { path: "new dir/renamed file.txt", changeType: "renamed" }, sensitive: false });
    expect(parsed[2]).toMatchObject({ file: { path: "copied/café.txt", changeType: "added" }, sensitive: true });
    expect(parsed[3]).toMatchObject({ file: { path: "notes/café résumé.md", changeType: "added" }, sensitive: false });

    const directory = await mkdtemp(join(tmpdir(), "context-bridge-z-"));
    try {
      await git(directory, "init", "--quiet");
      await git(directory, "config", "user.email", "test@example.invalid");
      await git(directory, "config", "user.name", "Context Bridge test");
      await mkdir(join(directory, "dir with spaces"), { recursive: true });
      await writeFile(join(directory, "dir with spaces", "first file.txt"), "one\n", "utf8");
      await git(directory, "add", "dir with spaces/first file.txt");
      await git(directory, "commit", "--quiet", "-m", "initial");

      await git(directory, "mv", "dir with spaces/first file.txt", "dir with spaces/café file.txt");
      await writeFile(join(directory, "dir with spaces", "café file.txt"), "two\n", "utf8");
      await writeFile(join(directory, "dir with spaces", "untracked résumé.txt"), "notes\n", "utf8");

      const inspection = await inspectRepository(directory);
      expect(inspection.files).toEqual(
        expect.arrayContaining([
          { path: "dir with spaces/café file.txt", changeType: "renamed" },
          { path: "dir with spaces/untracked résumé.txt", changeType: "added" }
        ])
      );
      await expect(collectGitDiff(directory, 10_000)).resolves.toContain("two");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("excludes renames from sensitive paths to safe filenames in real Git repositories", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-bridge-sensitive-mv-"));
    try {
      await git(directory, "init", "--quiet");
      await git(directory, "config", "user.email", "test@example.invalid");
      await git(directory, "config", "user.name", "Context Bridge test");
      await writeFile(join(directory, "secret.key"), "synthetic-key-material\n", "utf8");
      await git(directory, "add", "secret.key");
      await git(directory, "commit", "--quiet", "-m", "initial");

      await git(directory, "mv", "secret.key", "safe-notes.txt");
      const inspection = await inspectRepository(directory);
      expect(inspection.dirty).toBe(true);
      expect(inspection.files).toEqual([]);
      expect(inspection.status).toBe("");
      await expect(collectGitDiff(directory, 10_000)).resolves.toBe("");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("handles newly initialized repositories without commits and captures both staged and unstaged changes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-bridge-empty-git-"));
    const outDir = join(directory, "out");
    try {
      await git(directory, "init", "--quiet");
      await writeFile(join(directory, "initial.ts"), "export const v = 1;\n", "utf8");
      await git(directory, "add", "initial.ts");
      await writeFile(join(directory, "initial.ts"), "export const v = 2; // unstaged edit\n", "utf8");

      const inspection = await inspectRepository(directory);
      expect(inspection.commit).toBeUndefined();
      expect(inspection.dirty).toBe(true);
      expect(inspection.files).toEqual([{ path: "initial.ts", changeType: "added" }]);
      expect(inspection.warnings?.[0]).toContain("no commits");

      const diff = await collectGitDiff(directory, 10_000);
      expect(diff).toContain("export const v = 1;");
      expect(diff).toContain("export const v = 2; // unstaged edit");

      const result = await runCliBuffered(["handoff", "--repo", directory, "--out", outDir, "--objective", "Bootstrap project"]);
      expect(result.exitCode).toBe(0);
      const handoff = JSON.parse(await readFile(join(outDir, "handoff.json"), "utf8")) as {
        project: { commit?: string };
        warnings: string[];
      };
      expect(handoff.project.commit).toBeUndefined();
      expect(handoff.warnings.some((w) => w.includes("no commits"))).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("redacts each diff batch before applying maxBytes so large secrets do not block later diffs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-bridge-diff-batch-"));
    try {
      await git(directory, "init", "--quiet");
      await git(directory, "config", "user.email", "test@example.invalid");
      await git(directory, "config", "user.name", "Context Bridge test");
      await writeFile(join(directory, "01-leak.txt"), "base\n", "utf8");
      await writeFile(join(directory, "02-app.ts"), "export const ok = false;\n", "utf8");
      await git(directory, "add", ".");
      await git(directory, "commit", "--quiet", "-m", "initial");

      await writeFile(
        join(directory, "01-leak.txt"),
        `-----BEGIN PRIVATE KEY-----\n${"A".repeat(900)}\n-----END PRIVATE KEY-----\n`,
        "utf8"
      );
      await writeFile(join(directory, "02-app.ts"), "export const ok = true;\n", "utf8");

      const diff = await collectGitDiff(directory, 400, 12);
      expect(diff).not.toContain("AAAA");
      expect(diff).toContain("[REDACTED PRIVATE KEY]");
      expect(diff).toContain("export const ok = true;");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("normalizes and redacts manual transcripts consistently across handoff and import and rejects invalid inputs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-bridge-transcript-"));
    const outDir = join(directory, "out");
    const secret = "synthetic-cli-transcript-secret";
    try {
      await git(directory, "init", "--quiet");
      const validTranscript = join(directory, "transcript.txt");
      await writeFile(validTranscript, `Step 1: tested api_key="${secret}"\n`, "utf8");

      const importResult = await runCliBuffered(["import", validTranscript]);
      expect(importResult.exitCode).toBe(0);
      expect(importResult.stdout).not.toContain(secret);
      const importedEvents = JSON.parse(importResult.stdout) as Array<{ content: string; source: string }>;
      expect(importedEvents[0]?.content).toContain('api_key="[REDACTED]"');

      const okResult = await runCliBuffered([
        "handoff",
        "--repo", directory,
        "--transcript", validTranscript,
        "--out", outDir,
        "--objective", "Transfer context safely"
      ]);
      expect(okResult.exitCode).toBe(0);
      expect(okResult.stdout).not.toContain(secret);

      const handoffJson = await readFile(join(outDir, "handoff.json"), "utf8");
      const handoffMd = await readFile(join(outDir, "HANDOFF.md"), "utf8");
      expect(handoffJson).not.toContain(secret);
      expect(handoffMd).not.toContain(secret);
      expect(handoffJson).toContain('api_key=\\"[REDACTED]\\"');

      const whitespaceTranscript = join(directory, "empty.txt");
      await writeFile(whitespaceTranscript, "   \n\t  ", "utf8");
      const badResult = await runCliBuffered([
        "handoff",
        "--repo", directory,
        "--transcript", whitespaceTranscript,
        "--out", join(directory, "out2")
      ]);
      expect(badResult.exitCode).toBe(1);
      expect(badResult.stderr).toContain("non-whitespace");

      const oversizedTranscript = join(directory, "oversized.txt");
      await writeFile(oversizedTranscript, "x".repeat(200_001), "utf8");
      const oversizedHandoff = await runCliBuffered(["handoff", "--repo", directory, "--transcript", oversizedTranscript]);
      expect(oversizedHandoff.exitCode).toBe(1);
      expect(oversizedHandoff.stderr).toContain("exceeds the 200000-byte transcript limit");
      const oversizedImport = await runCliBuffered(["import", oversizedTranscript]);
      expect(oversizedImport.exitCode).toBe(1);
      expect(oversizedImport.stderr).toContain("exceeds the 200000-byte transcript limit");

      const transcriptDir = join(directory, "transcript-dir");
      await mkdir(transcriptDir, { recursive: true });
      const dirHandoff = await runCliBuffered(["handoff", "--repo", directory, "--transcript", transcriptDir]);
      expect(dirHandoff.exitCode).toBe(1);
      expect(dirHandoff.stderr).toContain("regular file");
      const dirImport = await runCliBuffered(["import", transcriptDir]);
      expect(dirImport.exitCode).toBe(1);
      expect(dirImport.stderr).toContain("regular file");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("runs validate and generate end-to-end via runCli", async () => {
    const directory = await mkdtemp(join(tmpdir(), "context-bridge-cli-artifacts-"));
    const handoffPath = join(directory, "input-handoff.json");
    const generatedDir = join(directory, "generated");
    try {
      await writeFile(handoffPath, JSON.stringify(sampleHandoff, null, 2), "utf8");

      const validateOk = await runCliBuffered(["validate", handoffPath]);
      expect(validateOk.exitCode).toBe(0);
      expect(validateOk.stdout).toContain("Valid handoff.");

      const generateOk = await runCliBuffered(["generate", "--out", generatedDir, handoffPath]);
      expect(generateOk.exitCode).toBe(0);
      expect(await readFile(join(generatedDir, "HANDOFF.md"), "utf8")).toContain("Fix the API startup error");
      expect(await readFile(join(generatedDir, "handoff.json"), "utf8")).toContain("handoff-demo-001");

      const invalidPath = join(directory, "invalid.json");
      await writeFile(invalidPath, "{}", "utf8");
      const validateFail = await runCliBuffered(["validate", invalidPath]);
      expect(validateFail.exitCode).toBe(1);
      expect(validateFail.stderr).toContain("Error:");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("validates CLI flags while allowing legitimate hyphen-prefixed option values", async () => {
    expect(() => parseCliArgs(["--repo"], { valueOptions: ["--repo"], booleanFlags: [], maxPositionals: 0 })).toThrow("requires a value");
    expect(() => parseCliArgs(["--objective", "--overwrite"], { valueOptions: ["--objective"], booleanFlags: ["--overwrite"], maxPositionals: 0 })).toThrow("requires a value before --overwrite");
    expect(() => parseCliArgs(["--objective", "--repo"], { valueOptions: ["--objective", "--repo"], booleanFlags: [], maxPositionals: 0 })).toThrow("requires a value before --repo");
    expect(() => parseCliArgs(["--repo", "--help"], { valueOptions: ["--repo"], booleanFlags: [], maxPositionals: 0 })).toThrow("requires a value before --help");
    expect(() => parseCliArgs(["--repo", "a", "--repo", "b"], { valueOptions: ["--repo"], booleanFlags: [], maxPositionals: 0 })).toThrow("cannot be specified more than once");
    expect(() => parseCliArgs(["--objective", "   "], { valueOptions: ["--objective"], booleanFlags: [], maxPositionals: 0 })).toThrow("must not be empty");
    expect(() => parseCliArgs(["--unknown"], { valueOptions: [], booleanFlags: [], maxPositionals: 0 })).toThrow("Unknown option");

    const parsedHyphenObjective = parseCliArgs(["--objective", "- Follow up on bug"], {
      valueOptions: ["--objective"],
      booleanFlags: [],
      maxPositionals: 0
    });
    expect(parsedHyphenObjective.options.get("--objective")).toBe("- Follow up on bug");

    const parsedGenerate = parseCliArgs(["--out", "artifacts", "handoff.json", "--overwrite"], {
      valueOptions: ["--out"],
      booleanFlags: ["--overwrite"],
      maxPositionals: 1
    });
    expect(parsedGenerate.options.get("--out")).toBe("artifacts");
    expect(parsedGenerate.positionals).toEqual(["handoff.json"]);
    expect(parsedGenerate.flags.has("--overwrite")).toBe(true);

    const missingFlagVal = await runCliBuffered(["inspect", "--repo"]);
    expect(missingFlagVal.exitCode).toBe(1);
    expect(missingFlagVal.stderr).toContain("requires a value");

    const swappedFlagVal = await runCliBuffered(["handoff", "--objective", "--overwrite"]);
    expect(swappedFlagVal.exitCode).toBe(1);
    expect(swappedFlagVal.stderr).toContain("requires a value before --overwrite");

    const duplicateFlagVal = await runCliBuffered(["inspect", "--repo", ".", "--repo", "."]);
    expect(duplicateFlagVal.exitCode).toBe(1);
    expect(duplicateFlagVal.stderr).toContain("cannot be specified more than once");

    const directory = await mkdtemp(join(tmpdir(), "context-bridge-hyphen-obj-"));
    const outDir = join(directory, "out");
    try {
      await git(directory, "init", "--quiet");
      const hyphenObjectiveResult = await runCliBuffered([
        "handoff",
        "--repo", directory,
        "--objective", "- Follow up on bug",
        "--out", outDir
      ]);
      expect(hyphenObjectiveResult.exitCode).toBe(0);
      const handoff = JSON.parse(await readFile(join(outDir, "handoff.json"), "utf8")) as {
        task: { objective: string };
      };
      expect(handoff.task.objective).toBe("- Follow up on bug");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("enforces diff limits in UTF-8 bytes without splitting characters", () => {
    expect(truncateUtf8("aé", 2)).toBe("a");
    expect(truncateUtf8("aé", 3)).toBe("aé");
  });
});
