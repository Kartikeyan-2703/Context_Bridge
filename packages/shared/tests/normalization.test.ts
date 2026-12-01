import { describe, expect, it } from "vitest";
import { normalizeManualTranscript, redactNormalizedEvent, redactSensitiveText } from "../src/normalization.js";

describe("normalization redaction", () => {
  it("redacts metadata whose key identifies it as a credential", () => {
    const event = redactNormalizedEvent({
      id: "record-1",
      source: "manual",
      kind: "note",
      references: [],
      metadata: { apiKey: "plain-secret-value", label: "safe" }
    });

    expect(event.metadata).toEqual({ apiKey: "[REDACTED]", label: "safe" });
  });

  it("redacts quoted, JSON, Bearer, provider-key, JWT, database-URL, .env, and private-key secrets", () => {
    const syntheticCases: Array<[string, string, string]> = [
      ['api_key="synthetic-quoted-secret"', "synthetic-quoted-secret", 'api_key="[REDACTED]"'],
      ["API_KEY='synthetic-single-quoted'", "synthetic-single-quoted", "API_KEY='[REDACTED]'"],
      ['{"apiKey":"synthetic-json-key"}', "synthetic-json-key", '{"apiKey":"[REDACTED]"}'],
      ['{"token": "synthetic-json-token", "ok": true}', "synthetic-json-token", '{"token": "[REDACTED]", "ok": true}'],
      ["Authorization: Bearer synthetic.bearer.token-123", "synthetic.bearer.token-123", "Authorization: Bearer [REDACTED]"],
      ["Key: AIzaSySyntheticTestKeyValue1234567890", "AIzaSySyntheticTestKeyValue1234567890", "Key: [REDACTED]"],
      ["AWS: AKIASYNTHETICEXAMPLE12", "AKIASYNTHETICEXAMPLE12", "AWS: [REDACTED]"],
      ["JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.syntheticSig", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.syntheticSig", "JWT [REDACTED]"],
      ["postgres://testuser:testpass@localhost:5432/context_bridge", "testpass", "postgres://[REDACTED]@localhost:5432/context_bridge"],
      ["CONTEXT_BRIDGE_API_TOKEN=synthetic-env-token-value-1234567890", "synthetic-env-token-value-1234567890", "CONTEXT_BRIDGE_API_TOKEN=[REDACTED]"],
      [
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----",
        "MIIEvQIBADANBgkqhkiG9w0BAQEF",
        "[REDACTED PRIVATE KEY]"
      ]
    ];

    for (const [input, secret, expected] of syntheticCases) {
      const redacted = redactSensitiveText(input);
      expect(redacted).not.toContain(secret);
      expect(redacted).toBe(expected);
      expect(redactSensitiveText(redacted)).toBe(expected);
    }
  });

  it("preserves normal text, JSON structure, and safe URLs without false-positive redaction", () => {
    const safeInputs = [
      "The developer reviewed token rotation, API key management, and password hashing guidance.",
      '{"status":"ok","tokenCount":42,"url":"https://example.com/@maintainer/docs"}',
      "Bearer authentication requires explicit server-side verification."
    ];

    for (const safe of safeInputs) {
      expect(redactSensitiveText(safe)).toBe(safe);
    }
  });

  it("rejects empty manual transcripts and validates the generated event", () => {
    expect(() => normalizeManualTranscript("manual", "   ")).toThrow("non-whitespace");
    expect(normalizeManualTranscript("manual", "Useful context")[0]).toMatchObject({
      source: "manual",
      content: "Useful context"
    });
  });
});
