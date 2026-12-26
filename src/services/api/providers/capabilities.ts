import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { effectiveModelMetadata } from "../../../config/modelMetadata.js";
import { ConfigurationError } from "../../../config/values.js";
import type { ModelProfile } from "./profile.js";

/** Preserve protocol defaults when caching is unknown, but respect a confirmed restriction. */
export function allowsPromptCaching(profile: ModelProfile): boolean {
  const metadata = effectiveModelMetadata(profile);
  return metadata.cache || metadata.sources.cache === "unknown";
}

/** Explicit capability restrictions apply to generation and auxiliary requests alike. */
export function validateDeclaredCapabilities(
  profile: ModelProfile,
  params: { tools?: readonly object[]; messages: readonly MessageParam[] },
): void {
  const metadata = effectiveModelMetadata(profile);
  if (!metadata.tools && params.tools?.length)
    throw new ConfigurationError(
      `models.${profile.id}.capabilities.tools`,
      "this profile disables tool calls; select a capable profile or remove tools for this request.",
    );
  if (!metadata.vision && metadata.sources.vision !== "unknown") {
    const image = params.messages.some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some(
          (block) =>
            block.type === "image" ||
            (block.type === "tool_result" &&
              Array.isArray(block.content) &&
              block.content.some((part) => part.type === "image")),
        ),
    );
    if (image)
      throw new ConfigurationError(
        `models.${profile.id}.capabilities.vision`,
        "this profile disables images; select a capable profile or remove the image.",
      );
  }
}
