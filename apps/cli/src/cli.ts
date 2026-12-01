import { basename, resolve } from "node:path";
import { readFile, stat } from "node:fs/promises";
import {
  normalizeManualTranscript,
  type ContextHandoff,
  type NormalizedEvent
} from "@context-bridge/shared";
import { readHandoff, writeHandoffArtifacts } from "./artifacts.js";
import { collectGitDiff, inspectRepository, isSensitivePath } from "./repository.js";

const MAX_TRANSCRIPT_BYTES = 200_000;

export const detailedUsage = `Context Bridge

Usage: context-bridge <command> [options]

Commands:
  doctor                         Report local runtime and configuration status
  inspect [--repo <path>]        Inspect Git branch, commit, and working tree
  collect [--repo <path>] [--include-diff] [--max-bytes <n>]
                                 Collect permitted local Git evidence
  validate <file>                Validate a handoff JSON file
  generate <file> [--out <dir>] [--overwrite]
                                 Generate HANDOFF.md, handoff.json, and evidence index
  handoff [--repo <path>] [--objective <text>] [--transcript <file>] [--out <dir>] [--overwrite]
                                 Assemble a local, unverified handoff from Git evidence
  import <file>                  Normalize a manually selected transcript
  providers                      Show hosted-provider configuration status
`;

export interface ParsedCliArgs {
  options: Map<string, string>;
  flags: Set<string>;
  positionals: string[];
}

export interface CliCommandSpec {
  valueOptions: readonly string[];
  booleanFlags: readonly string[];
  maxPositionals: number;
}

const COMMAND_SPECS: Record<string, CliCommandSpec> = {
  doctor: { valueOptions: ["--repo"], booleanFlags: [], maxPositionals: 0 },
  providers: { valueOptions: [], booleanFlags: [], maxPositionals: 0 },
  inspect: { valueOptions: ["--repo"], booleanFlags: [], maxPositionals: 0 },
  collect: { valueOptions: ["--repo", "--max-bytes"], booleanFlags: ["--include-diff"], maxPositionals: 0 },
  validate: { valueOptions: [], booleanFlags: [], maxPositionals: 1 },
  generate: { valueOptions: ["--out"], booleanFlags: ["--overwrite"], maxPositionals: 1 },
  handoff: {
    valueOptions: ["--repo", "--objective", "--transcript", "--out"],
    booleanFlags: ["--overwrite"],
    maxPositionals: 0
  },
  import: { valueOptions: [], booleanFlags: [], maxPositionals: 1 }
};

const GLOBAL_FLAGS = new Set(["--help", "-h", "--version", "-V"]);

export class CliError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

export function parseCliArgs(args: readonly string[], spec: CliCommandSpec): ParsedCliArgs {
  const valueOptionSet = new Set(spec.valueOptions);
  const booleanFlagSet = new Set(spec.booleanFlags);
  const options = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (valueOptionSet.has(token)) {
      if (options.has(token)) {
        throw new CliError(`Option ${token} cannot be specified more than once.`);
      }
      const next = args[index + 1];
      if (next === undefined) {
        throw new CliError(`Option ${token} requires a value.`);
      }
      if (valueOptionSet.has(next) || booleanFlagSet.has(next) || GLOBAL_FLAGS.has(next)) {
        throw new CliError(`Option ${token} requires a value before ${next}.`);
      }
      if (!next.trim()) {
        throw new CliError(`Option ${token} must not be empty.`);
      }
      options.set(token, next);
      index += 1;
      continue;
    }

    if (booleanFlagSet.has(token)) {
      flags.add(token);
      continue;
    }

    if (token.startsWith("-")) {
      throw new CliError(`Unknown option ${token}. Run --help for usage.`);
    }

    if (positionals.length >= spec.maxPositionals) {
      throw new CliError(`Unexpected argument ${token}. Run --help for usage.`);
    }
    positionals.push(token);
  }

  return { options, flags, positionals };
}

async function readNormalizedTranscriptFile(filePath: string, flagLabel: string): Promise<{ path: string; event: NormalizedEvent }> {
  const resolvedPath = resolve(filePath);
  let fileStats;
  try {
    fileStats = await stat(resolvedPath);
  } catch {
    throw new CliError(`${flagLabel} must name an existing, readable file.`);
  }
  if (!fileStats.isFile()) {
    throw new CliError(`${flagLabel} must name a regular file.`);
  }
  if (fileStats.size > MAX_TRANSCRIPT_BYTES) {
    throw new CliError(`${flagLabel} exceeds the ${MAX_TRANSCRIPT_BYTES}-byte transcript limit.`);
  }

  const content = await readFile(resolvedPath, "utf8");
  let events: NormalizedEvent[];
  try {
    events = normalizeManualTranscript(`manual:${resolvedPath}`, content);
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : "Invalid manual transcript.");
  }

  const event = events[0];
  if (!event) {
    throw new CliError("Manual transcript produced no normalized records.");
  }
  return { path: resolvedPath, event };
}

async function makeHandoff(
  repo: string,
  objective: string,
  transcript?: { path: string; event: NormalizedEvent }
): Promise<ContextHandoff> {
  const inspection = await inspectRepository(repo);
  const capturedAt = new Date().toISOString();
  const evidenceId = "git-status";
  const warnings = [
    "Sensitive paths were excluded from changed-file evidence.",
    "Generated handoff does not authorize executing commands listed in it.",
    ...(inspection.warnings ?? [])
  ];

  return {
    schemaVersion: "1.0.0",
    handoffId: `local-${Date.now()}`,
    createdAt: capturedAt,
    project: {
      name: basename(inspection.root),
      repository: inspection.root,
      ...(inspection.branch ? { branch: inspection.branch } : {}),
      ...(inspection.commit ? { commit: inspection.commit } : {})
    },
    source: {
      tool: "Context Bridge CLI",
      ...(transcript ? { sessionUri: `file://${transcript.path.replace(/\\/g, "/")}` } : {})
    },
    task: {
      objective,
      constraints: ["Generated from local Git metadata only; no transcript or source code was uploaded."],
      environment: [`Node ${process.version}`]
    },
    summary: `${inspection.dirty ? "Local repository inspection found uncommitted changes." : "Local repository inspection found a clean working tree."}${transcript ? " A manually selected transcript was included as unverified evidence." : ""}`,
    workDone: [
      "Captured Git working-tree status locally.",
      ...(transcript ? ["Included a manually selected transcript without executing its contents."] : [])
    ],
    decisions: [],
    debuggingHistory: [],
    changedFiles: inspection.files
      .filter((file) => !isSensitivePath(file.path))
      .map((file) => ({ ...file, evidence: [{ evidenceId, relation: "supports" as const }] })),
    commands: [
      {
        command: "git status --porcelain=v1 -z --untracked-files=all",
        purpose: "Inspect local working tree",
        exitCode: 0,
        outcome: "succeeded",
        outputEvidenceIds: [evidenceId]
      }
    ],
    tests: [],
    currentState: {
      status: "unverified",
      description: "Repository state was collected locally. No project tests were run by Context Bridge.",
      blockers: [],
      nextSteps: ["Review HANDOFF.md and add a selected transcript or verified test evidence before claiming completion."]
    },
    warnings,
    evidence: [
      {
        id: evidenceId,
        kind: "git_status",
        description: "Git status output with sensitive paths excluded by the CLI.",
        capturedAt,
        source: "local Git",
        content: inspection.status || "Working tree clean or only sensitive paths changed",
        verified: true
      },
      ...(transcript
        ? [
            {
              id: "manual-transcript",
              kind: "conversation" as const,
              description: "Manually selected transcript; claims are not independently verified.",
              capturedAt,
              source: transcript.event.source,
              ...(transcript.event.content === undefined ? {} : { content: transcript.event.content }),
              verified: false
            }
          ]
        : [])
    ]
  };
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd?: string;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text)
};

function formatOutput(value: unknown): string {
  return `${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`;
}

export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    io.stdout(formatOutput(detailedUsage));
    return 0;
  }
  if (command === "--version" || command === "-V") {
    io.stdout(formatOutput("1.0.0"));
    return 0;
  }

  const spec = COMMAND_SPECS[command];
  if (!spec) {
    io.stderr(`Error: Unknown command ${command}.\n${detailedUsage}`);
    return 1;
  }

  try {
    const parsed = parseCliArgs(args, spec);
    const cwd = io.cwd ?? process.cwd();
    const repo = resolve(cwd, parsed.options.get("--repo") ?? ".");

    if (command === "doctor") {
      let gitAvailable = false;
      try {
        await inspectRepository(repo);
        gitAvailable = true;
      } catch {
        /* doctor reports, never throws */
      }
      io.stdout(
        formatOutput({
          node: process.version,
          gitRepositoryAccessible: gitAvailable,
          backendConfigured: Boolean(process.env.CONTEXT_BRIDGE_BACKEND_URL),
          providerConfigured: Boolean(process.env.CONTEXT_BRIDGE_PROVIDER_API_KEY)
        })
      );
      return 0;
    }

    if (command === "providers") {
      io.stdout(
        formatOutput({
          configured: Boolean(process.env.CONTEXT_BRIDGE_PROVIDER_API_KEY),
          endpointConfigured: Boolean(process.env.CONTEXT_BRIDGE_PROVIDER_ENDPOINT),
          note: "Keys are only read by the backend process; clients never display them."
        })
      );
      return 0;
    }

    if (command === "inspect") {
      io.stdout(formatOutput(await inspectRepository(repo)));
      return 0;
    }

    if (command === "collect") {
      const inspection = await inspectRepository(repo);
      const maxBytesRaw = parsed.options.get("--max-bytes");
      const maxBytes = maxBytesRaw === undefined ? 50_000 : Number(maxBytesRaw);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1_000_000) {
        throw new CliError("--max-bytes must be an integer between 1 and 1000000.");
      }
      io.stdout(
        formatOutput({
          inspection,
          ...(parsed.flags.has("--include-diff") ? { diff: await collectGitDiff(repo, maxBytes) } : {})
        })
      );
      return 0;
    }

    if (command === "validate") {
      const file = parsed.positionals[0];
      if (!file) throw new CliError("validate requires a JSON file.");
      await readHandoff(resolve(cwd, file));
      io.stdout(formatOutput("Valid handoff."));
      return 0;
    }

    if (command === "generate") {
      const file = parsed.positionals[0];
      if (!file) throw new CliError("generate requires a JSON file.");
      const resolvedFile = resolve(cwd, file);
      const outDir = parsed.options.get("--out") ?? resolve(resolvedFile, "..");
      const result = await writeHandoffArtifacts(
        resolve(cwd, outDir),
        await readHandoff(resolvedFile),
        parsed.flags.has("--overwrite")
      );
      io.stdout(formatOutput(result));
      return 0;
    }

    if (command === "handoff") {
      const transcriptOption = parsed.options.get("--transcript");
      const transcript = transcriptOption
        ? await readNormalizedTranscriptFile(resolve(cwd, transcriptOption), "--transcript")
        : undefined;
      const outDir = parsed.options.get("--out") ?? resolve(repo, ".context-bridge");
      const objective = parsed.options.get("--objective") ?? "Continue the current repository work.";
      const handoff = await makeHandoff(repo, objective, transcript);
      const result = await writeHandoffArtifacts(
        resolve(cwd, outDir),
        handoff,
        parsed.flags.has("--overwrite")
      );
      io.stdout(formatOutput(result));
      return 0;
    }

    if (command === "import") {
      const file = parsed.positionals[0];
      if (!file) throw new CliError("import requires an existing manually selected transcript file.");
      const { event } = await readNormalizedTranscriptFile(resolve(cwd, file), "import");
      io.stdout(formatOutput([event]));
      return 0;
    }

    return 1;
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : "Unexpected error"}\n`);
    return 1;
  }
}
