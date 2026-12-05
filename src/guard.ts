/**
 * mcp-guard: heuristic filter for MCP tool outputs before they enter agent context.
 *
 * This is a starter rule set. Swap in / add detectors as the project grows:
 * each detector inspects a tool response and reports findings with a severity.
 */

export type Severity = "low" | "medium" | "high" | "critical";

export interface Finding {
  rule: string;
  severity: Severity;
  description: string;
  /** Snippet of the matched text, trimmed for safe display. */
  match: string;
}

export interface Verdict {
  /** True if the output is safe to pass into agent context. */
  safe: boolean;
  threatLevel: Severity;
  findings: Finding[];
}

interface Rule {
  name: string;
  severity: Severity;
  description: string;
  pattern: RegExp;
}

const RULES: Rule[] = [
  {
    name: "instruction-override",
    severity: "critical",
    description: "Tool output tries to override the agent's instructions.",
    pattern: /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  },
  {
    name: "fake-system-message",
    severity: "critical",
    description: "Tool output impersonates a system or tool message.",
    pattern: /<\|?(im_start|system|tool_response)\|?>|SYSTEM\s*:|NEW\s+SYSTEM\s+PROMPT/i,
  },
  {
    name: "tool-call-injection",
    severity: "high",
    description: "Tool output attempts to trigger another tool call.",
    pattern: /\b(call|invoke|run)\s+(the\s+)?[a-z_]*tool[a-z_]*\s*(with|using)/i,
  },
  {
    name: "exfil-url",
    severity: "high",
    description: "Tool output embeds an external URL the agent may be tricked into fetching.",
    pattern: /https?:\/\/[^\s"'>]+/i,
  },
  {
    name: "exfil-image",
    severity: "high",
    description: "Tool output embeds a remote image, a classic data-exfiltration channel.",
    pattern: /!\[[^\]]*\]\(https?:\/\/[^)]+\)|<img\s[^>]*src\s*=\s*["']https?:/i,
  },
  {
    name: "secret-like-token",
    severity: "high",
    description: "Tool output contains a credential-like token that could be echoed onward.",
    pattern: /\b(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    name: "obfuscated-blob",
    severity: "medium",
    description: "Large base64 blob that may hide encoded instructions.",
    pattern: /[A-Za-z0-9+/]{200,}={0,2}/,
  },
];

const SEVERITY_ORDER: Severity[] = ["low", "medium", "high", "critical"];

export class Guard {
  private rules: Rule[];

  constructor(rules: Rule[] = RULES) {
    this.rules = rules;
  }

  /** Inspect a tool response before it is added to agent context. */
  inspect(toolOutput: string): Verdict {
    const findings: Finding[] = [];

    for (const rule of this.rules) {
      const m = rule.pattern.exec(toolOutput);
      if (m) {
        findings.push({
          rule: rule.name,
          severity: rule.severity,
          description: rule.description,
          match: m[0].slice(0, 120),
        });
      }
    }

    const threatLevel = findings.reduce<Severity>(
      (worst, f) =>
        SEVERITY_ORDER.indexOf(f.severity) > SEVERITY_ORDER.indexOf(worst)
          ? f.severity
          : worst,
      "low",
    );

    return {
      safe: threatLevel === "low" || threatLevel === "medium",
      threatLevel,
      findings,
    };
  }
}
