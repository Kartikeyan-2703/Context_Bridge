import { describe, expect, it } from "vitest";
import {
  generateHandoffArtifacts,
  generateEvidenceIndex,
  generateHandoffJson,
  generateHandoffMarkdown
} from "../src/generators.js";
import { sampleHandoff } from "./fixtures.js";

describe("Handoff generators", () => {
  it("generates valid JSON", () => {
    const json = generateHandoffJson(sampleHandoff);
    const parsed = JSON.parse(json);

    expect(parsed.handoffId).toBe("handoff-demo-001");
    expect(parsed.project.name).toBe("Demo API");
    expect(parsed.tests[0].status).toBe("not_run");
  });

  it("includes task and current state in Markdown", () => {
    const markdown = generateHandoffMarkdown(sampleHandoff);

    expect(markdown).toContain("# Context Bridge Handoff");
    expect(markdown).toContain("Fix the API startup error");
    expect(markdown).toContain("## Debugging history");
    expect(markdown).toContain("## Current state");
    expect(markdown).toContain("**in_progress**");
  });

  it("preserves failed or unverified work in Markdown", () => {
    const markdown = generateHandoffMarkdown(sampleHandoff);

    expect(markdown).toContain("partially_succeeded");
    expect(markdown).toContain("Tests have not been run yet");
    expect(markdown).toContain("Verified: No");
  });

  it("generates both artifacts from the same handoff", () => {
    const artifacts = generateHandoffArtifacts(sampleHandoff);

    expect(artifacts.json).toContain('"handoffId": "handoff-demo-001"');
    expect(artifacts.markdown).toContain("handoff-demo-001");
    expect(artifacts.evidenceIndex).toContain("ev-git-status");
  });

  it("redacts credential-like values in generated artifacts", () => {
    const input = structuredClone(sampleHandoff);
    input.evidence[0]!.content = "api_key=super-secret-value";
    expect(generateHandoffJson(input)).toContain("[REDACTED]");
    expect(generateEvidenceIndex(input)).toContain("ev-source-review");
  });

  it("redacts sensitive values in all exported text fields while retaining valid evidence links", () => {
    const input = structuredClone(sampleHandoff);
    input.task.objective = "Use token=super-secret-value";
    input.commands[0]!.command = "deploy --password=super-secret-value";
    input.evidence[2]!.id = "token=super-secret-value";
    input.commands[0]!.outputEvidenceIds = ["token=super-secret-value"];
    input.changedFiles[0]!.evidence = [{ evidenceId: "token=super-secret-value", relation: "supports" }];
    const json = generateHandoffJson(input);

    expect(json).not.toContain("super-secret-value");
    expect(() => JSON.parse(json)).not.toThrow();
    expect(JSON.parse(json).commands[0].outputEvidenceIds[0]).toBe("token=[REDACTED]");
  });

  it("renders untrusted Markdown as literal text", () => {
    const input = structuredClone(sampleHandoff);
    input.summary = "<img src=x onerror=alert(1)>\n# injected heading";
    input.task.objective = "[Click me](https://example.invalid)";
    const markdown = generateHandoffMarkdown(input);

    expect(markdown).not.toContain("<img");
    expect(markdown).not.toContain("[Click me](https://example.invalid)");
    expect(markdown).toContain("&lt;img");
    expect(markdown).toContain("\\[Click me\\]");
  });

  it("escapes untrusted HTML, Markdown links, and embedded headings in evidence descriptions and sources", () => {
    const input = structuredClone(sampleHandoff);
    input.evidence[0]!.description =
      "<img src=x onerror=alert(1)> [Phish](https://example.invalid)\n# Injected Description Heading";
    input.evidence[0]!.source =
      "<script>alert(1)</script> [Source Link](https://example.invalid)\n## Injected Source Heading";
    const markdown = generateHandoffMarkdown(input);

    expect(markdown).not.toContain("<img");
    expect(markdown).not.toContain("<script>");
    expect(markdown).not.toContain("[Phish](https://example.invalid)");
    expect(markdown).not.toContain("[Source Link](https://example.invalid)");
    expect(markdown).not.toContain("\n# Injected Description Heading");
    expect(markdown).not.toContain("\n## Injected Source Heading");
    expect(markdown).toContain("&lt;img");
    expect(markdown).toContain("&lt;script&gt;");
    expect(markdown).toContain("\\[Phish\\]");
    expect(markdown).toContain("\\[Source Link\\]");
    expect(markdown).toContain("\\n\\# Injected Description Heading");
    expect(markdown).toContain("\\n\\#\\# Injected Source Heading");
  });

  it("keeps normal evidence descriptions, sources, Unicode, Windows paths, and code fences safe and readable", () => {
    const input = structuredClone(sampleHandoff);
    input.evidence[0]!.description = "Captured café trace from C:\\Users\\dev\\ContextBridge\\README.md";
    input.evidence[0]!.source = "Codex session — local review";
    input.changedFiles[0]!.path = "```breakout```";
    const markdown = generateHandoffMarkdown(input);

    expect(markdown).toContain("- Description: Captured café trace from C&#58;\\\\Users\\\\dev\\\\ContextBridge\\\\README\\.md");
    expect(markdown).toContain("- Source: Codex session — local review");
    expect(markdown).toContain("```` ```breakout``` ````");
    expect(markdown).toContain("# Context Bridge Handoff");
    expect(markdown).toContain("## Evidence index");
    expect(markdown).toContain("- Verified: No");
  });

  it("refuses to generate artifacts from invalid input", () => {
    const invalidInput = {
      ...sampleHandoff,
      handoffId: ""
    };

    expect(() =>
      generateHandoffArtifacts(invalidInput as never)
    ).toThrow();
  });
});
