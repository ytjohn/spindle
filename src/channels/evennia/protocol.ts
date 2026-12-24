/**
 * Evennia webclient WebSocket protocol helpers.
 *
 * Every frame is a JSON envelope of the form `[cmdname, [args], {kwargs}]`.
 * See https://www.evennia.com/docs/latest/Concepts/OOB.html for the
 * full reference. Outbound `text` is what a human types at the prompt;
 * inbound `text` is what the MUD would have printed.
 */

export type Envelope = [string, unknown[], Record<string, unknown>];

export function encode(
  cmd: string,
  args: unknown[] = [],
  kwargs: Record<string, unknown> = {}
): string {
  return JSON.stringify([cmd, args, kwargs]);
}

/** Returns null if the raw frame is not a valid envelope. */
export function decode(raw: string): Envelope | null {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string") return null;
    const [cmd, args = [], kwargs = {}] = parsed as [
      string,
      unknown[]?,
      Record<string, unknown>?,
    ];
    return [cmd, args ?? [], kwargs ?? {}];
  } catch {
    return null;
  }
}

/**
 * Strip Evennia formatting noise:
 *   - ANSI-style color codes (`|r`, `|g`, `|n`, `|[X`, …)
 *   - Webclient HTML tags (`<span class="...">`, `<br>`, etc.)
 *   - HTML entities (`&nbsp;`, `&amp;`, `&lt;`, `&gt;`, `&quot;`)
 *
 * Webclient frames wrap say/emote content in `<span class="">...</span>`
 * and use `<br>` for line breaks. Leaving those in clutters the model's
 * context and — more importantly — breaks substring-based echo suppress
 * (`"hi"` won't match `<span class="">"hi"</span>`).
 */
export function stripEvenniaColor(text: string): string {
  return text
    .replace(/\|[a-zA-Z0-9*_]/g, "")
    .replace(/\|\[/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"');
}
