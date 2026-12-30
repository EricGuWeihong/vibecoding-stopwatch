import { createHash } from "node:crypto";
import type { DshQuestionObservation } from "../providers/dsh/question-adapter.ts";
import {
  WATCH_QUESTION_LIMITS,
  sanitizeWatchText,
  type WatchQuestionItem,
  type WatchQuestionPrompt,
} from "../../../shared/watch-ui/index.ts";
import { watchDisplayText } from "./watch-font.ts";

/**
 * DSH marks its suggested choice by suffixing the label; the suffix is not shown.
 * Same pattern as DSH's QuestionComposer: "(Recommended)", "(推荐)" or "（推荐）".
 */
const RECOMMENDED_SUFFIX = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/iu;

export function isRecommendedLabel(label: string): boolean {
  return RECOMMENDED_SUFFIX.test(label);
}

/** More unknown glyphs than this share and the wearer cannot read it reliably. */
const MAX_MISSING_SHARE = 0.2;

/**
 * Text as the Watch shows it: symbols respelled, missing glyphs as "?", and,
 * past the device field, shortened with an ellipsis. Null when it would be
 * empty or mostly unreadable - only then does the wearer go to the desktop.
 */
function displayable(text: string, maxBytes: number): string | null {
  const shown = watchDisplayText(sanitizeWatchText(text, Number.MAX_SAFE_INTEGER));
  if (shown.total === 0 || shown.missing > Math.max(1, shown.total * MAX_MISSING_SHARE)) return null;
  const whole = shown.text.trim();
  if (!whole) return null;
  if (Buffer.byteLength(whole, "utf8") <= maxBytes) return whole;
  return `${sanitizeWatchText(whole, maxBytes - Buffer.byteLength("…", "utf8")).trimEnd()}…`;
}

/**
 * Same default rule as DSH's own question card: a multi-select starts with every
 * recommended option ticked; a single-select pre-selects only when its first
 * option is the recommended one.
 */
export function questionDefaults(labels: readonly string[], multi: boolean): number[] {
  if (multi) return labels.flatMap((label, index) => isRecommendedLabel(label) ? [index] : []);
  return labels.length > 0 && isRecommendedLabel(labels[0]!) ? [0] : [];
}

function projectItems(observation: DshQuestionObservation): WatchQuestionItem[] | null {
  const limits = WATCH_QUESTION_LIMITS;
  const questions = observation.questions;
  if (!observation.answerable || questions.length < 1 || questions.length > limits.maxItems) return null;
  const items: WatchQuestionItem[] = [];
  for (const question of questions) {
    // Option descriptions are only hints and are not sent. The detail (for a
    // plan-review, the plan) is shown under the question, shortened if needed.
    // The id is echoed back verbatim, so it must survive the wire unchanged.
    if (sanitizeWatchText(question.id, limits.itemIdBytes) !== question.id || !question.id) return null;
    const text = displayable(question.question, limits.textBytes);
    if (text === null) return null;
    if (question.options.length < 1 || question.options.length > limits.maxOptions) return null;
    const labels = question.options.map((option) => option.label);
    const options: string[] = [];
    for (const label of labels) {
      const display = displayable(label.replace(RECOMMENDED_SUFFIX, ""), limits.optionBytes);
      if (display === null) return null;
      options.push(display);
    }
    // Two choices that read the same on the Watch cannot be told apart.
    if (new Set(options).size !== options.length) return null;
    // The header is a short label above the question; the question text carries
    // the meaning. One that does not fit is left out rather than cut.
    const header = question.header === undefined ? null : displayable(question.header, limits.headerBytes);
    const detail = question.detail === undefined ? null : displayable(question.detail, limits.detailBytes);
    items.push({
      id: question.id,
      text,
      ...(header ? { header } : {}),
      ...(detail ? { detail } : {}),
      multi: question.multiSelect,
      options,
      defaults: questionDefaults(labels, question.multiSelect),
    });
  }
  if (new Set(items.map((item) => item.id)).size !== items.length) return null;
  return items;
}

/** Short digest of exactly what the wearer is shown and answers against. */
export function questionContentHash(items: readonly WatchQuestionItem[] | null): string {
  const content = (items ?? []).map((item) => [item.text, item.detail ?? null, item.options, item.multi, item.defaults]);
  return createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 8);
}

/**
 * Wire id: `<companion requestId>#<content hash>`. The hash makes an answer to
 * a question whose content changed under the same Companion id arrive with an
 * id the Bridge no longer projects, so it is refused as stale instead of
 * mapping the wearer's indexes onto different choices. A Companion id too long
 * for the device field is replaced by a digest; such a question is unanswerable.
 */
function wireRequestId(companionRequestId: string, hash: string): { readonly id: string; readonly fits: boolean } {
  const id = `${companionRequestId}#${hash}`;
  if (Buffer.byteLength(id, "utf8") <= WATCH_QUESTION_LIMITS.requestIdBytes) return { id, fits: true };
  const digest = createHash("sha256").update(companionRequestId).digest("hex").slice(0, 32);
  return { id: `dsh-question:${digest}#${hash}`, fits: false };
}

export function projectWatchQuestion(
  observation: DshQuestionObservation,
  context: { readonly hostId: string; readonly title: string },
): WatchQuestionPrompt {
  const projected = projectItems(observation);
  const requestId = wireRequestId(observation.requestId, questionContentHash(projected));
  const items = requestId.fits ? projected : null;
  return {
    requestId: requestId.id,
    provider: "dsh",
    hostId: context.hostId,
    sessionId: observation.sessionId,
    title: sanitizeWatchText(context.title, WATCH_QUESTION_LIMITS.titleBytes) || "DSH question",
    answerable: items !== null,
    ...(items ? { items } : {}),
  };
}
