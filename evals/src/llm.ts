import { spawn } from "node:child_process";

/** One text completion: a system prompt and a single user message. */
export interface LlmRequest {
  system: string;
  prompt: string;
  maxTokens?: number;
}

export interface LlmBackend {
  name: string;
  complete(req: LlmRequest): Promise<string>;
}

/**
 * Environment for a nested `claude` process: everything except the variables that would tie it to a parent
 * Claude Code session (CLAUDECODE, CLAUDE_CODE_*, CLAUDE_*) or override its auth (ANTHROPIC_*).
 */
export function cleanChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(CLAUDE|ANTHROPIC)/.test(key) || key === "AI_AGENT") continue;
    out[key] = value;
  }
  return out;
}

/** Text of a `claude -p --output-format json` answer; throws on an error result. */
export function parseClaudeCliOutput(stdout: string): string {
  let parsed: { result?: unknown; is_error?: boolean; subtype?: string };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`claude CLI did not return JSON: ${stdout.slice(0, 300)}`);
  }
  if (parsed.is_error || typeof parsed.result !== "string") {
    throw new Error(
      `claude CLI error (${parsed.subtype ?? "no result"}): ${String(parsed.result).slice(0, 300)}`,
    );
  }
  return parsed.result;
}

/** Shells out to the local Claude Code CLI: no API key needed where the CLI is logged in. */
export function claudeCliBackend(model = process.env.EVALS_CLAUDE_MODEL ?? "sonnet"): LlmBackend {
  const timeoutMs = 240_000;
  return {
    name: `claude-cli:${model}`,
    complete(req) {
      const args = [
        "-p",
        "--output-format",
        "json",
        "--model",
        model,
        // No CLAUDE.md, hooks, MCP servers or tools: a plain completion.
        "--safe-mode",
        "--tools",
        "",
        "--no-session-persistence",
        "--system-prompt",
        req.system,
      ];
      return new Promise((resolve, reject) => {
        const child = spawn("claude", args, {
          env: cleanChildEnv(process.env),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error(`claude CLI timed out after ${timeoutMs / 1000} s`));
        }, timeoutMs);
        child.stdout.on("data", (d) => {
          stdout += d;
        });
        child.stderr.on("data", (d) => {
          stderr += d;
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          try {
            resolve(parseClaudeCliOutput(stdout));
          } catch (err) {
            reject(new Error(`${(err as Error).message} (exit ${code}; stderr: ${stderr.slice(0, 300)})`));
          }
        });
        child.stdin.end(req.prompt);
      });
    },
  };
}

/** Anthropic API through the official SDK; reads ANTHROPIC_API_KEY from the environment. */
export function anthropicBackend(
  model = process.env.EVALS_ANTHROPIC_MODEL ?? "claude-sonnet-5-5",
): LlmBackend {
  return {
    name: `anthropic:${model}`,
    async complete(req) {
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      const client = new Anthropic();
      const msg = await client.messages.create({
        model,
        max_tokens: req.maxTokens ?? 2000,
        system: req.system,
        messages: [{ role: "user", content: req.prompt }],
      });
      return msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    },
  };
}

export function backendFromEnv(env: NodeJS.ProcessEnv = process.env): LlmBackend {
  const name = env.LLM_BACKEND ?? "claude-cli";
  if (name === "claude-cli") return claudeCliBackend();
  if (name === "anthropic") return anthropicBackend();
  throw new Error(`LLM_BACKEND must be claude-cli or anthropic, got ${name}`);
}

/** Calls the backend, retrying transient failures (CLI hiccups, overload) with a short pause. */
export async function completeWithRetry(backend: LlmBackend, req: LlmRequest, tries = 3): Promise<string> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await backend.complete(req);
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
    }
  }
  throw last;
}
