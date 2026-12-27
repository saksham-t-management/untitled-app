/** Stage 5D: email assistant model settings (server-only values; status is redacted). */
import type { EnvMap } from "@/lib/offices";

export const DEFAULT_EMAIL_MODEL = "claude-opus-5-5";
export const EFFORTS = ["low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];

export type AssistantSettings = {
  apiKey: string;
  model: string;
  effort: Effort;
  /** Plain reason when the key is missing (SDK/model availability is checked at runtime). */
  reason: string | null;
};

export function parseAssistantSettings(env: EnvMap): {
  settings: AssistantSettings;
  errors: string[];
} {
  const errors: string[] = [];
  const apiKey = (env.AIS_ANTHROPIC_API_KEY ?? "").trim();
  const model = (env.EMAIL_MODEL ?? "").trim() || DEFAULT_EMAIL_MODEL;
  if (!/^[A-Za-z0-9._:@-]{3,100}$/.test(model))
    errors.push("EMAIL_MODEL must be a model identifier.");
  const e = (env.EMAIL_CHAT_EFFORT ?? "").trim().toLowerCase() || "medium";
  let effort: Effort = "medium";
  if ((EFFORTS as readonly string[]).includes(e)) effort = e as Effort;
  else errors.push("EMAIL_CHAT_EFFORT must be low, medium or high.");
  return {
    settings: {
      apiKey,
      model,
      effort,
      reason: apiKey
        ? null
        : "The email assistant is not configured (set AIS_ANTHROPIC_API_KEY).",
    },
    errors,
  };
}
