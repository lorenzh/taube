import type { ContentChunk } from "@agentclientprotocol/sdk";

type Message = { final?: boolean };

function metaField(meta: unknown, key: string): unknown {
  if (typeof meta === "object" && meta !== null && Object.hasOwn(meta, key))
    return (meta as Record<string, unknown>)[key];
}

export function isSubagentChunk({ _meta }: ContentChunk) {
  return !!metaField(_meta?.claudeCode, "parentToolUseId");
}

function codexPhase({ _meta }: ContentChunk) {
  return metaField(_meta?.codex, "phase");
}

export function messageKey(chunk: ContentChunk) {
  if (typeof chunk.messageId === "string" && chunk.messageId.length > 0)
    return `id:${chunk.messageId}`;
  const phase = codexPhase(chunk);
  if (typeof phase === "string" && phase.length > 0) return `phase:${phase}`;
}

// Feed only agent_message_chunk updates from the prompted ACP session. Keep
// message IDs opaque. Taube's follow-up receipt IDs identify outgoing prompts.
export class FinalResponseCapture {
  private readonly messages = new Map<string, Message>();
  private readonly parts: { message: Message; text: string }[] = [];
  private readonly anonymousFinal: Message = { final: true };
  private latest?: Message;
  private hasFinal = false;
  private conflictingPhase = false;
  private idsOnly = true;

  add(chunk: ContentChunk) {
    // claude-agent-acp can forward a child assistant on the parent's session.
    if (isSubagentChunk(chunk)) return;
    const phase = codexPhase(chunk);
    const message = this.message(chunk.messageId, phase);
    if (!message) return;
    if (phase != null) this.setPhase(message, phase);
    const { content } = chunk;
    if (content.type !== "text" || message.final === false) return;
    const last = this.parts.at(-1);
    if (last?.message === message) last.text += content.text;
    else this.parts.push({ message, text: content.text });
  }

  private message(messageId: ContentChunk["messageId"], phase: unknown) {
    const identified = typeof messageId === "string" && messageId.length > 0;
    if (!identified || phase != null) this.idsOnly = false;
    if (identified) {
      const message = this.messages.get(messageId) ?? {};
      this.messages.set(messageId, message);
      this.latest = message;
      return message;
    }
    if (phase === "final_answer") return this.anonymousFinal;
  }

  private setPhase(message: Message, phase: unknown) {
    const final = phase === "final_answer";
    if (message.final !== undefined && message.final !== final)
      this.conflictingPhase = true;
    message.final = final;
    this.hasFinal ||= final;
  }

  // Keep the text designated final, in wire order, even when some final
  // chunks have no ID. Without a phase, every assistant chunk must have an ID
  // and only the last assistant message's text blocks qualify.
  response(): string | null {
    if (this.conflictingPhase || (!this.hasFinal && !this.idsOnly)) return null;
    let response: string | null = null;
    for (const { message, text } of this.parts) {
      if (this.hasFinal ? message.final : message === this.latest)
        response = (response ?? "") + text;
    }
    return response;
  }
}
