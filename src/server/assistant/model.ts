/**
 * Streaming model adapter. Production uses Anthropic's streaming SDK
 * (`@anthropic-ai/sdk`), loaded only when installed, with the configured
 * EMAIL_MODEL confirmed available before use. Nothing substitutes another
 * provider or model; if anything is missing the assistant reports unavailable.
 */
import type { AssistantSettings } from "@/lib/assistantSettings";

export type TextBlock = { type: "text"; text: string };
export type ToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
};
export type ToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
};
export type ModelMessage = {
  role: "user" | "assistant";
  content: string | Array<TextBlock | ToolUseBlock | ToolResultBlock>;
};
export type ToolDef = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};
export type StepResult = {
  content: Array<TextBlock | ToolUseBlock>;
  stopReason: string | null;
  usage: { input: number; output: number };
};
export interface ChatModel {
  readonly name: string;
  step(
    p: {
      system: string;
      messages: ModelMessage[];
      tools: ToolDef[];
      /** Final step: the model must answer without calling tools. */
      noTools: boolean;
      maxTokens: number;
    },
    onText: (t: string) => void,
    signal: AbortSignal,
  ): Promise<StepResult>;
}
export type ModelAvailability =
  | { ok: true; model: ChatModel }
  | { ok: false; reason: string };

/** Public, generic provider error (details stay in sanitized logs). */
export class ModelError extends Error {
  name = "ModelError";
}

const SDK = "@anthropic-ai/sdk";
type SdkClient = {
  models: { retrieve: (id: string) => Promise<{ id: string }> };
  messages: {
    stream: (
      body: Record<string, unknown>,
      opts: { signal: AbortSignal },
    ) => {
      on: (ev: "text", f: (t: string) => void) => unknown;
      finalMessage: () => Promise<{
        content: Array<{
          type: string;
          text?: string;
          id?: string;
          name?: string;
          input?: unknown;
        }>;
        stop_reason: string | null;
        usage: { input_tokens: number; output_tokens: number };
      }>;
    };
  };
};

let cache: { key: string; at: number; result: ModelAvailability } | null = null;

/** Resolve the configured Anthropic model, confirming availability (cached 10 minutes). */
export async function anthropicModel(
  s: AssistantSettings,
): Promise<ModelAvailability> {
  if (!s.apiKey) return { ok: false, reason: s.reason ?? "Not configured." };
  const key = `${s.model}|${s.effort}|${s.apiKey.slice(-6)}`;
  if (cache && cache.key === key && Date.now() - cache.at < 600000)
    return cache.result;
  let Ctor: new (o: Record<string, unknown>) => SdkClient;
  try {
    const mod = (await import(/* @vite-ignore */ SDK)) as {
      default: new (o: Record<string, unknown>) => SdkClient;
    };
    Ctor = mod.default;
  } catch {
    return {
      ok: false,
      reason:
        "The email assistant is unavailable: the Anthropic SDK is not installed.",
    };
  }
  const client = new Ctor({ apiKey: s.apiKey, maxRetries: 2 });
  let result: ModelAvailability;
  try {
    await client.models.retrieve(s.model);
    result = { ok: true, model: sdkModel(client, s) };
  } catch (e) {
    const status = (e as { status?: number }).status;
    console.error(
      `[assistant] model check failed: ${(e as Error).name} ${status ?? ""}`,
    );
    result = {
      ok: false,
      reason:
        status === 404
          ? `The email assistant is unavailable: model ${s.model} is not available to this account.`
          : status === 401 || status === 403
            ? "The email assistant is unavailable: the Anthropic key was refused."
            : "The email assistant is unavailable right now.",
    };
    // Transient failures are re-checked sooner.
    cache = {
      key,
      at: status === 404 || status === 401 ? Date.now() : Date.now() - 540000,
      result,
    };
    return result;
  }
  cache = { key, at: Date.now(), result };
  return result;
}
export const resetModelCache = () => {
  cache = null;
};

function sdkModel(client: SdkClient, s: AssistantSettings): ChatModel {
  return {
    name: s.model,
    async step(p, onText, signal) {
      try {
        const stream = client.messages.stream(
          {
            model: s.model,
            max_tokens: p.maxTokens,
            system: p.system,
            messages: p.messages,
            tools: p.tools,
            tool_choice: p.noTools ? { type: "none" } : { type: "auto" },
            output_config: { effort: s.effort },
          },
          { signal },
        );
        stream.on("text", onText);
        const m = await stream.finalMessage();
        return {
          content: m.content
            .filter((b) => b.type === "text" || b.type === "tool_use")
            .map((b) =>
              b.type === "text"
                ? { type: "text" as const, text: b.text ?? "" }
                : {
                    type: "tool_use" as const,
                    id: String(b.id),
                    name: String(b.name),
                    input: b.input,
                  },
            ),
          stopReason: m.stop_reason,
          usage: { input: m.usage.input_tokens, output: m.usage.output_tokens },
        };
      } catch (e) {
        if (signal.aborted) throw e;
        console.error(
          `[assistant] model step failed: ${(e as Error).name} ${(e as { status?: number }).status ?? ""}`,
        );
        throw new ModelError("The assistant service returned an error.");
      }
    },
  };
}
