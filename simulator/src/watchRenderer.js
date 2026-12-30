// 466x466 Canvas port of the firmware screens in
// firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/app_vibe_coding.cpp
// (buildChrome, buildProviderHeader, buildQuotaArcs, buildHome, buildTasks,
// buildNotifications, buildSettings, buildApproval, buildQuestion,
// buildRecording, buildReview) and app_fft/view/view.cpp. Coordinates, sizes,
// colours and fonts follow the LVGL calls there; the comments name the call each
// block mirrors. LVGL arcs use degrees clockwise from 3 o'clock, as Canvas does.
import { clampRatio } from "../../shared/watch-ui/index.ts";
import {
  FW,
  PROVIDER_COLOR,
  PROVIDER_IDS,
  PROVIDER_TAB_FILL,
  PROVIDER_TAB_TEXT,
  PROVIDER_TINT,
  PROVIDER_TITLE,
  PROVIDER_UPPER,
  STATUS,
  actionSectionTone,
  alertStatusText,
  collectPending,
  formatAge,
  inboxPage,
  layoutInbox,
  listPageCount,
  LIST_PAGE_ROWS,
  notificationActionText,
  pendingUnread,
  statusColor,
  toneForAlert,
  toneForHistory,
  toneForTask,
  unreadCount,
  unreadTone,
  wizardSelected,
} from "./firmwareUi.js";

export const WATCH_SIZE = 466;
const CENTER = 233;
const TAU = Math.PI * 2;

// Montserrat Medium is the face LVGL's built-in fonts are generated from; the
// app registers it as "VibeMontserrat" (styles.css). The CJK face of the device
// is Source Han Sans SC, which Noto Sans SC is the same design as.
const LATIN_STACK = '"VibeMontserrat", "Montserrat", "Segoe UI", sans-serif';
const CJK_STACK = '"Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", sans-serif';

// lv_font_montserrat_N line_height / base_line, and vibecoding_cjk_22's.
const MONTSERRAT = {
  10: [11, 2], 14: [16, 3], 16: [18, 3], 18: [21, 4], 20: [22, 4], 22: [24, 4], 24: [27, 5], 28: [30, 5],
};
const CJK_METRICS = [24, 4];

function metrics(font, size) {
  if (font === "cjk") return CJK_METRICS;
  if (font === "cmd") return MONTSERRAT[16];
  return MONTSERRAT[size] ?? [Math.round(size * 1.15), Math.round(size * 0.2)];
}

export function lineHeight(font, size) {
  return metrics(font, size)[0];
}

// vibecoding_cjk_22 carries CJK glyphs and CJK punctuation only; everything in
// lv_font_montserrat_18's range (ASCII, the degree sign, the bullet) falls back to it.
function isLatin(char) {
  const code = char.codePointAt(0);
  return (code >= 0x20 && code <= 0x7e) || code === 0xb0 || code === 0x2022;
}

// commandFont() is Montserrat 16 with the CJK face behind it.
function runsOf(text, font, size) {
  if (font !== "cjk" && font !== "cmd") return [{ text, css: `${size}px ${LATIN_STACK}` }];
  const latinSize = font === "cmd" ? 16 : 18;
  const runs = [];
  for (const char of text) {
    const css = isLatin(char) ? `${latinSize}px ${LATIN_STACK}` : `22px ${CJK_STACK}`;
    const last = runs[runs.length - 1];
    if (last && last.css === css) last.text += char;
    else runs.push({ text: char, css });
  }
  return runs;
}

let fallbackMeasure = null;

function measureContext() {
  if (fallbackMeasure) return fallbackMeasure;
  if (typeof OffscreenCanvas !== "undefined") {
    fallbackMeasure = new OffscreenCanvas(1, 1).getContext("2d");
  } else if (typeof document !== "undefined") {
    fallbackMeasure = document.createElement("canvas").getContext("2d");
  }
  return fallbackMeasure;
}

/** Text width in px. Without a canvas (unit tests) an average glyph width stands in. */
export function measureText(ctx, text, font, size, letterSpace = 0) {
  const context = ctx ?? measureContext();
  if (!context) {
    let width = 0;
    const latinSize = font === "cjk" ? 18 : font === "cmd" ? 16 : size;
    for (const char of text) width += isLatin(char) ? latinSize * 0.62 : 22;
    return width + letterSpace * [...text].length;
  }
  let width = 0;
  context.save();
  context.letterSpacing = `${letterSpace}px`;
  for (const run of runsOf(text, font, size)) {
    context.font = run.css;
    width += context.measureText(run.text).width;
  }
  context.restore();
  return width;
}

function fillRuns(ctx, text, x, baseline, font, size, letterSpace) {
  let cursor = x;
  ctx.letterSpacing = `${letterSpace}px`;
  for (const run of runsOf(text, font, size)) {
    ctx.font = run.css;
    ctx.fillText(run.text, cursor, baseline);
    cursor += ctx.measureText(run.text).width;
  }
}

const NO_LINE_START = new Set([..."，。、；：？！）】》」』”’…·,.;:?!)]}%"]);

/** Greedy wrap: CJK breaks anywhere, Latin at spaces; closing punctuation never starts a line. */
export function wrapText(ctx, text, width, font, size, letterSpace = 0) {
  const tokens = text.match(/[\x21-\x7e\u00b0\u2022]+|\s+|[\s\S]/gu) ?? [];
  const lines = [];
  let line = "";
  for (const token of tokens) {
    if (token === "\n") {
      lines.push(line);
      line = "";
      continue;
    }
    const candidate = line + token;
    if (!line || measureText(ctx, candidate.trimEnd(), font, size, letterSpace) <= width || NO_LINE_START.has(token[0])) {
      line = candidate;
      continue;
    }
    lines.push(line.trimEnd());
    line = /^\s+$/.test(token) ? "" : token;
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines;
}

function ellipsize(ctx, text, width, font, size, letterSpace = 0, force = false) {
  if (!force && measureText(ctx, text, font, size, letterSpace) <= width) return text;
  const chars = [...text];
  while (chars.length && measureText(ctx, `${chars.join("")}...`, font, size, letterSpace) > width) chars.pop();
  return `${chars.join("").trimEnd()}...`;
}

/**
 * Draws one LVGL label whose box starts at (x, top). `width` is the box width
 * for alignment; text sits at the top of the box like an LVGL label.
 * Returns the drawn height.
 */
function label(ctx, text, options) {
  const {
    x, top, width = null, font = "m", size = 14, color = FW.white, align = "left", letterSpace = 0,
    bold = false, lineSpace = 0, wrap = false, maxLines = Infinity, dots = false, clipWidth = null,
  } = options;
  const [lh, bl] = metrics(font, size);
  let lines = wrap && width ? wrapText(ctx, text, width, font, size, letterSpace) : [text];
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = ellipsize(ctx, lines[maxLines - 1], width, font, size, letterSpace, true);
  }
  if (dots && width) lines = lines.map((line) => ellipsize(ctx, line, width, font, size, letterSpace));
  ctx.save();
  if (clipWidth) {
    ctx.beginPath();
    ctx.rect(x, top - 2, clipWidth, lines.length * (lh + lineSpace) + 4);
    ctx.clip();
  }
  ctx.fillStyle = color;
  ctx.textBaseline = "alphabetic";
  lines.forEach((line, index) => {
    const lineWidth = measureText(ctx, line, font, size, letterSpace);
    const boxWidth = width ?? lineWidth;
    const left = align === "center" ? x + (boxWidth - lineWidth) / 2 : align === "right" ? x + boxWidth - lineWidth : x;
    const baseline = top + index * (lh + lineSpace) + lh - bl;
    if (bold) fillRuns(ctx, line, left + 1, baseline, font, size, letterSpace);
    fillRuns(ctx, line, left, baseline, font, size, letterSpace);
  });
  ctx.restore();
  return lines.length * lh + Math.max(0, lines.length - 1) * lineSpace;
}

function textBlockHeight(ctx, text, width, font, size, lineSpace = 0, maxLines = Infinity) {
  const count = Math.min(maxLines, Math.max(1, wrapText(ctx, text, width, font, size).length));
  return count * lineHeight(font, size) + (count - 1) * lineSpace;
}

/** lv_obj_align() of a w x h box inside `parent` (default: the screen). */
function place(align, offsetX, offsetY, width, height, parent = { x: 0, y: 0, w: WATCH_SIZE, h: WATCH_SIZE }) {
  const horizontal = align.endsWith("LEFT") || align === "LEFT_MID" ? "left"
    : align.endsWith("RIGHT") || align === "RIGHT_MID" ? "right" : "mid";
  const vertical = align.startsWith("TOP") ? "top" : align.startsWith("BOTTOM") ? "bottom" : "mid";
  const x = horizontal === "left" ? parent.x : horizontal === "right" ? parent.x + parent.w - width : parent.x + (parent.w - width) / 2;
  const y = vertical === "top" ? parent.y : vertical === "bottom" ? parent.y + parent.h - height : parent.y + (parent.h - height) / 2;
  return { x: x + offsetX, y: y + offsetY, w: width, h: height };
}

function inset(rect, by) {
  return { x: rect.x + by, y: rect.y + by, w: rect.w - 2 * by, h: rect.h - 2 * by };
}

function roundRect(ctx, rect, radius) {
  ctx.beginPath();
  ctx.roundRect(rect.x, rect.y, rect.w, rect.h, Math.min(radius, rect.w / 2, rect.h / 2));
}

/** addPill(): an LVGL object with fill and an inner border. */
function pill(ctx, rect, { fill, border = null, borderWidth = 1, radius = rect.h / 2, fillOpacity = 1 }) {
  ctx.save();
  if (fill && fillOpacity > 0) {
    roundRect(ctx, rect, radius);
    ctx.globalAlpha = fillOpacity;
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  if (border && borderWidth > 0) {
    roundRect(ctx, inset(rect, borderWidth / 2), Math.max(0, radius - borderWidth / 2));
    ctx.strokeStyle = border;
    ctx.lineWidth = borderWidth;
    ctx.stroke();
  }
  ctx.restore();
}

function lvArc(ctx, startDeg, endDeg, color, width, diameter = 430) {
  if (startDeg === endDeg) return;
  const radius = diameter / 2 - width / 2;
  ctx.save();
  ctx.beginPath();
  ctx.arc(CENTER, CENTER, radius, (startDeg * Math.PI) / 180, (endDeg * Math.PI) / 180);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.stroke();
  ctx.restore();
}

function chevron(ctx, cx, cy, direction, color, size = 16, stroke = 3) {
  const half = size / 2;
  const depth = size * 0.3;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = stroke;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (direction === "down" || direction === "up") {
    const d = direction === "down" ? depth : -depth;
    ctx.moveTo(cx - half, cy - d);
    ctx.lineTo(cx, cy + d);
    ctx.lineTo(cx + half, cy - d);
  } else {
    const d = direction === "right" ? depth : -depth;
    ctx.moveTo(cx - d, cy - half);
    ctx.lineTo(cx + d, cy);
    ctx.lineTo(cx - d, cy + half);
  }
  ctx.stroke();
  ctx.restore();
}

function tick(ctx, cx, cy, color) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(cx - 6, cy);
  ctx.lineTo(cx - 2, cy + 4);
  ctx.lineTo(cx + 6, cy - 5);
  ctx.stroke();
  ctx.restore();
}

function lightning(ctx, cx, cy) {
  ctx.save();
  ctx.fillStyle = FW.white;
  ctx.beginPath();
  ctx.moveTo(cx + 2, cy - 8);
  ctx.lineTo(cx - 5, cy + 1);
  ctx.lineTo(cx, cy + 1);
  ctx.lineTo(cx - 2, cy + 8);
  ctx.lineTo(cx + 5, cy - 1);
  ctx.lineTo(cx, cy - 1);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/** addFixedLabel(): a clipped box of `w` x `h`, text centred horizontally at its top. */
function fixedLabel(ctx, text, rect, font, size, color, { bold = false, align = "center", letterSpace = 0 } = {}) {
  if (!text) return;
  label(ctx, text, { x: rect.x, top: rect.y, width: rect.w, font, size, color, align, bold, letterSpace, clipWidth: rect.w + (bold ? 1 : 0) });
}

/** addLabel(): content-sized, aligned as a box. */
function autoLabel(ctx, text, alignName, offsetX, offsetY, font, size, color, { parent, letterSpace = 0 } = {}) {
  const width = measureText(ctx, text, font, size, letterSpace);
  const box = place(alignName, offsetX, offsetY, width, lineHeight(font, size), parent);
  label(ctx, text, { x: box.x, top: box.y, font, size, color, letterSpace });
  return box;
}

// ---------------------------------------------------------------- chrome

function clearScreen(ctx) {
  ctx.clearRect(0, 0, WATCH_SIZE, WATCH_SIZE);
  ctx.fillStyle = FW.black;
  ctx.fillRect(0, 0, WATCH_SIZE, WATCH_SIZE);
}

/** buildProviderHeader(): three overlapping capsules, the selected one on top. */
function drawProviderHeader(ctx, state) {
  const row = { x: 134, y: 67, w: 198, h: 40 };
  const tabs = { codex: 40, claude: 62, dsh: 84 };
  const current = state.currentProvider;
  const inactive = current === "codex" ? ["dsh", "claude"] : current === "claude" ? ["codex", "dsh"] : ["codex", "claude"];
  for (const provider of [...inactive, current]) {
    const rect = place("LEFT_MID", tabs[provider], 0, 74, 32, row);
    pill(ctx, rect, { fill: PROVIDER_TAB_FILL[provider], border: FW.black, borderWidth: 2 });
    if (provider === current) {
      const box = place("CENTER", 0, 0, 66, 26, inset(rect, 2));
      fixedLabel(ctx, PROVIDER_TITLE[provider], box, "m", 14, PROVIDER_TAB_TEXT[provider], { bold: true });
    }
  }
}

function drawBattery(ctx, state) {
  const box = place("BOTTOM_MID", state.batteryCharging ? 9 : 0, -25, 64, 24);
  fixedLabel(ctx, `${state.batteryPercent}%`, box, "m", 18, FW.white);
  if (state.batteryCharging) lightning(ctx, CENTER - 30, WATCH_SIZE - 29 - 9);
}

/** buildChrome(): clock, optional provider tabs, drawer hints, shoulder arcs and words, battery. */
function drawChrome(ctx, state, leftAction, rightAction, { showProvider = true, coloredKeys = false } = {}) {
  fixedLabel(ctx, state.timeText, { x: 0, y: 16, w: WATCH_SIZE, h: 21 }, "m", 18, FW.white);
  if (showProvider) drawProviderHeader(ctx, state);
  if (state.screen === "home") {
    chevron(ctx, CENTER, 43 + 10, "down", FW.muted);
    chevron(ctx, CENTER, WATCH_SIZE - 6 - 10, "up", FW.muted);
  } else if (state.screen === "settings") {
    chevron(ctx, CENTER, WATCH_SIZE - 6 - 10, "down", FW.muted);
  }
  lvArc(ctx, 214, 233, FW.leftKey, 12);
  lvArc(ctx, 307, 326, FW.rightKey, 12);
  fixedLabel(ctx, leftAction, place("TOP_LEFT", 68, 94, 86, 26), "m", 16, coloredKeys ? FW.leftKey : FW.white, { bold: true });
  fixedLabel(ctx, rightAction, place("TOP_RIGHT", -68, 94, 86, 26), "m", 16, coloredKeys ? FW.rightKey : FW.white, { bold: true });
  drawBattery(ctx, state);
}

/** buildDecisionKeys(): decision pages have no clock; arcs sit on the bezel. */
function drawDecisionKeys(ctx, leftAction, rightAction, chips) {
  lvArc(ctx, 214, 233, FW.leftKey, 9, 456);
  lvArc(ctx, 307, 326, FW.rightKey, 9, 456);
  const sides = [[leftAction, FW.leftKey, true], [rightAction, FW.rightKey, false]];
  for (const [text, color, left] of sides) {
    if (!text) continue;
    if (chips) {
      // addKeyChip(): outlined capsule, 30 tall, 12 px side padding, 2 px edge.
      const width = measureText(ctx, text, "m", 14, 1) + 2 * 12 + 2 * 2;
      const rect = place(left ? "TOP_LEFT" : "TOP_RIGHT", left ? 96 : -96, 64, width, 30);
      pill(ctx, rect, { fill: null, border: color, borderWidth: 2, radius: 15 });
      autoLabel(ctx, text, "CENTER", 0, 0, "m", 14, color, { parent: inset(rect, 2), letterSpace: 1 });
    } else {
      // addKeyLabel(): inset to x=100 so the bezel curve does not clip it.
      const rect = place(left ? "TOP_LEFT" : "TOP_RIGHT", left ? 100 : -100, 64, 110, 22);
      fixedLabel(ctx, text, rect, "m", 16, color, { bold: true, align: left ? "left" : "right", letterSpace: 1 });
    }
  }
}

/** buildDecisionMeta(): "1 / 2 •" plus a CJK heading on the top line. */
function drawDecisionMeta(ctx, text, cjk, color) {
  const labelWidth = measureText(ctx, text, "m", 14, 1);
  const tail = cjk ? ellipsize(ctx, cjk, 140, "cjk", 22) : "";
  const tailWidth = tail ? measureText(ctx, tail, "cjk", 22) : 0;
  const total = labelWidth + (tail ? 6 + tailWidth : 0);
  const row = place("TOP_MID", 0, 22, total, 26);
  label(ctx, text, { x: row.x, top: row.y + (26 - 16) / 2, font: "m", size: 14, color, letterSpace: 1 });
  if (tail) label(ctx, tail, { x: row.x + labelWidth + 6, top: row.y + (26 - 24) / 2, font: "cjk", size: 22, color });
}

// ---------------------------------------------------------------- home

function usageShade(level, providerColor) {
  const position = (Math.min(level, 4) * 255) / 4;
  const from = parseInt(FW.consumed.slice(1), 16);
  const to = parseInt(providerColor.slice(1), 16);
  const channel = (shift) => Math.floor((((from >> shift) & 0xff) * (255 - position) + ((to >> shift) & 0xff) * position) / 255);
  return `#${((channel(16) << 16) | (channel(8) << 8) | channel(0)).toString(16).padStart(6, "0")}`;
}

function quotaFillColor(tone, providerColor) {
  return tone >= 1 && tone <= 3 ? usageShade(tone + 1, providerColor) : providerColor;
}

function splitQuotaValue(value) {
  const at = value.lastIndexOf(" ");
  return at < 0 ? [value, ""] : [value.slice(0, at), value.slice(at + 1)];
}

/** buildQuotaArcs(): left rail 135..205 deg, right rail 335..55 deg, figures inside them. */
function drawQuotaArcs(ctx, provider, providerId) {
  const color = PROVIDER_COLOR[providerId];
  const { leftQuota: left, rightQuota: right } = provider;
  const railWidth = 7;
  lvArc(ctx, 135, 205, FW.consumed, railWidth);
  lvArc(ctx, 335, 55, FW.consumed, railWidth);
  if (left.mode === "remaining" && left.remainingRatio > 0) {
    lvArc(ctx, 135, 135 + Math.round(70 * clampRatio(left.remainingRatio)), quotaFillColor(left.tone, color), railWidth);
  }
  if (right.mode === "remaining" && right.remainingRatio > 0) {
    let start = 55 - Math.round(80 * clampRatio(right.remainingRatio));
    if (start < 0) start += 360;
    lvArc(ctx, start, 55, quotaFillColor(right.tone, color), railWidth);
  } else if (right.mode === "counter") {
    lvArc(ctx, 335, 55, color, railWidth);
  } else if (right.mode === "daily") {
    const span = 80;
    const days = 7;
    right.levels.slice(0, days).forEach((level, day) => {
      if (!level) return;
      let start = 335 + Math.floor((day * span + Math.floor(days / 2)) / days);
      let end = 335 + Math.floor(((day + 1) * span + Math.floor(days / 2)) / days);
      if (start >= 360) start -= 360;
      if (end >= 360) end -= 360;
      lvArc(ctx, start, end, usageShade(level, color), railWidth);
    });
  }
  for (const [quota, side] of [[left, "left"], [right, "right"]]) {
    const alignName = side === "left" ? "LEFT_MID" : "RIGHT_MID";
    const x = side === "left" ? 40 : -40;
    const [primary, suffix] = splitQuotaValue(quota.valueText);
    fixedLabel(ctx, quota.label, place(alignName, x, -20, 72, 20), "m", 14, color);
    fixedLabel(ctx, primary, place(alignName, x, 4, 72, 22), "m", 16, color, { bold: true });
    fixedLabel(ctx, suffix, place(alignName, x, 28, 72, 20), "m", 14, color);
    const footer = side === "right" && quota.mode === "daily" ? quota.detailText : quota.resetText;
    if (footer) fixedLabel(ctx, footer, place(alignName, x, 50, 86, 16), "m", 10, FW.muted);
  }
}

/** currentPetAssetId(): unknown ids (custom Codex pets included) fall back to the provider's own pet. */
export function petAssetFor(providerId, assetId) {
  if (assetId === "claude.buddy.default" || assetId === "codex.pet.redpanda" || assetId === "dsh.pet.whale") return assetId;
  return providerId === "claude" ? "claude.buddy.default" : providerId === "dsh" ? "dsh.pet.whale" : "codex.pet.redpanda";
}

function petFrame(pet, frameTime, freeze) {
  if (!pet?.frames?.length) return null;
  if (freeze || pet.frames.length === 1) return pet.frames[0];
  const total = pet.durations.reduce((sum, ms) => sum + ms, 0) || 1;
  let at = frameTime % total;
  for (let i = 0; i < pet.frames.length; i += 1) {
    if (at < pet.durations[i]) return pet.frames[i];
    at -= pet.durations[i];
  }
  return pet.frames[0];
}

export function homeStatusText(state) {
  const provider = state.providers[state.currentProvider];
  if (state.petReaction === "happy") {
    const phrases = provider.pet.interactionPhrases.length ? provider.pet.interactionPhrases : ["READY!"];
    return phrases[(Math.max(1, state.petReactionCount) - 1) % phrases.length];
  }
  return `${provider.activeCount} RUNNING`;
}

function drawHome(ctx, state, pets, frameTime, options) {
  clearScreen(ctx);
  drawChrome(ctx, state, "Task", "Voice");
  const providerId = state.currentProvider;
  const provider = state.providers[providerId];
  drawQuotaArcs(ctx, provider, providerId);

  // The pet: a 100x140 (whale 104x144) GIF scaled 368/256 about its centre.
  const assetId = petAssetFor(providerId, provider.pet.assetId);
  const pet = pets[assetId];
  const frame = petFrame(pet, frameTime, options.freezePets);
  if (frame) {
    const pulse = state.petReaction === "happy" ? Math.abs(Math.sin(frameTime / 165)) : 0;
    const scale = (368 + 29 * pulse) / 256;
    const width = pet.width * scale;
    const height = pet.height * scale;
    const yOffset = assetId === "dsh.pet.whale" ? 1 - 12 : 1;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(frame, CENTER - width / 2, CENTER + yOffset - height / 2, width, height);
    ctx.restore();
  }

  // Status line under the pet: an unread capsule, then the status text (layoutHomeStatusRow()).
  const status = homeStatusText(state);
  const statusColorValue = state.petReaction === "happy" ? FW.rightKey : FW.white;
  const items = collectPending(state);
  const unread = unreadCount(items, state.inboxRead ?? []);
  if (unread === 0) {
    fixedLabel(ctx, status, place("CENTER", 0, 128, 260, 28), "m", 18, statusColorValue);
    return;
  }
  const count = unread > 9 ? "9+ NEW" : `${unread} NEW`;
  const pillWidth = Math.round(measureText(ctx, count, "m", 14)) + 1 + 20;
  const textWidth = Math.min(Math.round(measureText(ctx, status, "m", 18)) + 2, 330 - pillWidth - 10);
  const left = -Math.trunc((pillWidth + 10 + textWidth) / 2);
  const lineCentre = 128 - 14 + Math.trunc(lineHeight("m", 18) / 2);
  const fill = statusColor(unreadTone(items, state.inboxRead ?? []));
  const pillRect = place("CENTER", left + Math.trunc(pillWidth / 2), lineCentre, pillWidth, 24);
  pill(ctx, pillRect, { fill, border: fill });
  fixedLabel(ctx, count, place("CENTER", 0, 1, pillWidth - 4, 18, inset(pillRect, 1)), "m", 14, FW.black, { bold: true });
  const textBox = place("CENTER", left + pillWidth + 10 + Math.trunc(textWidth / 2), 128, textWidth, 28);
  label(ctx, ellipsize(ctx, status, textWidth, "m", 18), { x: textBox.x, top: textBox.y, width: textWidth, font: "m", size: 18, color: statusColorValue, align: "center" });
}

// ---------------------------------------------------------------- tasks

function visibleTasks(state) {
  return state.tasks.filter((task) => task.provider === state.currentProvider);
}

function drawTasks(ctx, state) {
  clearScreen(ctx);
  const tasks = visibleTasks(state);
  const pages = listPageCount(tasks.length);
  const page = (state.taskPage ?? 0) >= pages ? 0 : state.taskPage ?? 0;
  drawChrome(ctx, state, "Back", pages > 1 ? "Next" : "", { showProvider: false });
  autoLabel(ctx, "TASKS", "TOP_MID", 0, 70, "m", 24, FW.white);
  if (pages > 1) autoLabel(ctx, `${page + 1}/${pages}`, "TOP_MID", 0, 104, "m", 14, FW.muted);
  const rows = tasks.slice(page * LIST_PAGE_ROWS, page * LIST_PAGE_ROWS + LIST_PAGE_ROWS);
  if (rows.length === 0) autoLabel(ctx, "NO TASKS", "CENTER", 0, 20, "m", 16, FW.muted);
  rows.forEach((task, i) => {
    const selected = task.id === state.selectedTaskId;
    const rect = place("TOP_MID", 0, 128 + i * 60, 334, 53);
    pill(ctx, rect, {
      fill: selected ? FW.panelPicked : FW.panel,
      border: selected ? FW.white : FW.panelEdge,
      borderWidth: selected ? 3 : 1,
    });
    const content = inset(rect, selected ? 3 : 1);
    const dot = place("LEFT_MID", 14, 0, 12, 12, content);
    ctx.save();
    ctx.beginPath();
    ctx.arc(dot.x + 6, dot.y + 6, 6, 0, TAU);
    ctx.fillStyle = statusColor(toneForTask(task));
    ctx.fill();
    ctx.restore();
    const title = place("LEFT_MID", 36, 0, 254, 24, content);
    label(ctx, task.title, { x: title.x, top: title.y, font: "cjk", size: 22, color: FW.white, clipWidth: 254 });
  });
}

// ---------------------------------------------------------------- notifications

/** Positions of the inbox page: headings and rows, as buildNotifications() stacks them. */
export function notificationLayout(state) {
  const items = collectPending(state);
  const read = state.inboxRead ?? [];
  const layout = layoutInbox(items, read);
  const page = inboxPage(state.notificationPage ?? 0, layout, state.notifications.length);
  let y = 128;
  const entries = page.rows.map((row, i) => {
    let heading = null;
    if (row.heading) {
      if (i > 0) y += 4;
      heading = y;
      y += 22;
    }
    const rect = place("TOP_MID", 0, y, 334, 60);
    y += 68;
    return { ...row, headingY: heading, rect };
  });
  return { items, layout, page, entries };
}

function drawInboxRow(ctx, rect, { history, selected, rail, title, titleColor, status, statusTint, source, time }) {
  pill(ctx, rect, {
    fill: history ? null : FW.panel,
    border: selected ? FW.white : history ? FW.historyEdge : FW.panel,
    borderWidth: selected ? 2 : 1,
    radius: 18,
  });
  const content = inset(rect, selected ? 2 : 1);
  const railRect = place("LEFT_MID", 12, 0, 4, 42, content);
  pill(ctx, railRect, { fill: rail, radius: 2 });
  const hasTime = Boolean(time);
  const titleWidth = hasTime ? 236 : 286;
  const titleBox = place("TOP_LEFT", 28, 6, titleWidth, 24, content);
  label(ctx, title || "SESSION", { x: titleBox.x, top: titleBox.y, width: titleWidth, font: "cjk", size: 22, color: titleColor, dots: true });
  const line = place("BOTTOM_LEFT", 28, -6, 0, 16, content);
  label(ctx, status, { x: line.x, top: line.y, font: "m", size: 14, color: statusTint, letterSpace: 1 });
  if (source) {
    const statusWidth = measureText(ctx, status, "m", 14, 1);
    label(ctx, ` \u2022 ${source}`, { x: line.x + statusWidth, top: line.y, font: "m", size: 14, color: STATUS.sourceGrey, letterSpace: 1 });
  }
  if (hasTime) autoLabel(ctx, time, "RIGHT_MID", -14, 0, "m", 14, FW.muted, { parent: content });
}

function drawNotifications(ctx, state) {
  clearScreen(ctx);
  const { items, layout, page, entries } = notificationLayout(state);
  drawChrome(ctx, state, "Close", page.pages > 1 ? `${page.page + 1}/${page.pages}` : "", { showProvider: false, coloredKeys: true });
  autoLabel(ctx, "NOTIFICATIONS", "TOP_MID", 0, 48, "m", 22, FW.white, { letterSpace: 1 });
  if (entries.length === 0) {
    autoLabel(ctx, "NO NOTIFICATIONS", "CENTER", 0, 20, "m", 16, FW.muted);
    return;
  }
  const read = state.inboxRead ?? [];
  const nowAge = (item) => formatAge(item.ageS);
  for (const entry of entries) {
    if (entry.headingY !== null) {
      const name = entry.section === "action" ? "ACTION" : entry.section === "completed" ? "COMPLETED" : "EARLIER";
      label(ctx, name, { x: 72, top: entry.headingY, font: "m", size: 14, color: FW.muted, letterSpace: 2 });
      if (entry.pending) {
        const action = entry.section === "action";
        const nameWidth = measureText(ctx, name, "m", 14, 2);
        const tone = action ? actionSectionTone(items, layout) : "completed";
        label(ctx, ` \u2022 ${action ? layout.action : layout.completed}`, {
          x: 72 + nameWidth, top: entry.headingY, font: "m", size: 14, color: statusColor(tone), letterSpace: 2,
        });
      }
    }
    if (entry.pending) {
      const item = items[entry.index];
      const unread = pendingUnread(item, read);
      const tone = statusColor(toneForAlert(item.kind));
      drawInboxRow(ctx, entry.rect, {
        history: false, selected: false, rail: tone, title: item.title, titleColor: unread ? FW.white : FW.seenText,
        status: alertStatusText(item.kind), statusTint: unread ? tone : FW.muted, source: PROVIDER_UPPER[item.provider], time: nowAge(item),
      });
    } else {
      const notice = state.notifications[entry.index];
      const tone = statusColor(toneForHistory(notice.action));
      drawInboxRow(ctx, entry.rect, {
        history: true, selected: notice.id === state.selectedNotificationId, rail: tone, title: notice.title, titleColor: FW.seenText,
        status: notificationActionText(notice.action), statusTint: tone, source: PROVIDER_UPPER[notice.provider], time: notice.timeText,
      });
    }
  }
}

// ---------------------------------------------------------------- settings

function drawSettings(ctx, state) {
  clearScreen(ctx);
  drawChrome(ctx, state, "Close", "Open", { showProvider: false });
  autoLabel(ctx, "SETTINGS", "TOP_MID", 0, 70, "m", 22, FW.white);
  const rows = [["CONNECTION", "AUTO / BLE"], ["COMPUTERS", "1 / 3"], ["VOICE / ASR", "BAILIAN"], ["DISPLAY / POWER", "AUTO"]];
  rows.forEach(([name, value], i) => {
    const rect = place("TOP_MID", 0, 128 + i * 60, 334, 53);
    pill(ctx, rect, { fill: FW.panel, border: FW.panelEdge });
    autoLabel(ctx, name, "LEFT_MID", 20, 0, "m", 16, FW.white, { parent: inset(rect, 1) });
    autoLabel(ctx, value, "RIGHT_MID", -18, 0, "m", 10, FW.muted, { parent: inset(rect, 1) });
  });
}

// ---------------------------------------------------------------- approval

/** buildApproval()'s flex column (x 58..408 from y 100, 8 px apart), shared by drawing and hit tests. */
export function approvalLayout(ctx, state) {
  const approval = state.approval;
  if (!approval) return null;
  const column = { x: CENTER - 175, w: 350 };
  let y = 100;
  const blocks = [];
  const title = approval.title || "APPROVAL";
  const titleHeight = textBlockHeight(ctx, title, 350, "cjk", 22, 4, 2);
  blocks.push({ kind: "title", rect: { x: column.x, y, w: 350, h: titleHeight } });
  y += titleHeight + 8;
  const hasDetail = Boolean(approval.detail);
  if (hasDetail && !state.approvalDetailsOpen) {
    blocks.push({ kind: "command", rect: { x: CENTER - 155, y, w: 310, h: 24 } });
    y += 24 + 8;
  }
  if (hasDetail) {
    const text = state.approvalDetailsOpen ? "HIDE" : "DETAILS";
    const width = measureText(ctx, `${text} `, "m", 14, 1) + 10;
    blocks.push({ kind: "details", text, rect: { x: CENTER - width / 2, y, w: width, h: 16 } });
    y += 16 + 8;
  }
  if (hasDetail && state.approvalDetailsOpen) {
    blocks.push({ kind: "box", rect: { x: CENTER - 165, y, w: 330, h: 196 } });
    return { approval, blocks };
  }
  y += 6 + 8;
  if (approval.allowApproveAll) {
    blocks.push({ kind: "allow", rect: { x: CENTER - 150, y, w: 300, h: 50 } });
    y += 50 + 8;
  }
  blocks.push({ kind: "interrupt", rect: { x: CENTER - 150, y, w: 300, h: 50 } });
  return { approval, blocks };
}

function drawApproval(ctx, state) {
  clearScreen(ctx);
  const layout = approvalLayout(ctx, state);
  if (!layout) {
    drawDecisionKeys(ctx, "REJECT", "APPROVE", true);
    autoLabel(ctx, "NO PENDING APPROVAL", "CENTER", 0, 0, "m", 18, FW.muted);
    return;
  }
  const { approval, blocks } = layout;
  const accent = PROVIDER_COLOR[approval.provider];
  for (const block of blocks) {
    const { rect } = block;
    switch (block.kind) {
      case "title":
        label(ctx, approval.title || "APPROVAL", { x: rect.x, top: rect.y, width: 350, font: "cjk", size: 22, color: FW.white, align: "center", wrap: true, lineSpace: 4, maxLines: 2 });
        break;
      case "command":
        label(ctx, approval.detail, { x: rect.x, top: rect.y, width: rect.w, font: "cmd", size: 16, color: FW.commandText, align: "center", dots: true });
        break;
      case "details": {
        const textWidth = measureText(ctx, `${block.text} `, "m", 14, 1);
        label(ctx, `${block.text} `, { x: rect.x, top: rect.y, font: "m", size: 14, color: accent, letterSpace: 1 });
        chevron(ctx, rect.x + textWidth + 3, rect.y + 8.5, state.approvalDetailsOpen ? "up" : "right", accent, 8, 2);
        break;
      }
      case "box": {
        pill(ctx, rect, { fill: FW.detailFill, border: FW.detailEdge, radius: 16 });
        ctx.save();
        roundRect(ctx, inset(rect, 1), 15);
        ctx.clip();
        label(ctx, approval.detail, { x: rect.x + 13, top: rect.y + 13, width: rect.w - 26, font: "cmd", size: 16, color: FW.detailText, wrap: true, lineSpace: 6 });
        ctx.restore();
        break;
      }
      case "allow":
        pill(ctx, rect, { fill: FW.neutralFill, border: FW.neutralEdge });
        fixedLabel(ctx, "ALLOW FOR SESSION", place("CENTER", 0, 0, 260, 18, inset(rect, 1)), "m", 14, FW.white, { bold: true });
        break;
      case "interrupt":
        pill(ctx, rect, { fill: FW.stopFill });
        fixedLabel(ctx, "INTERRUPT TASK", place("CENTER", 0, 0, 260, 18, rect), "m", 14, FW.stopText, { bold: true });
        break;
      default:
        break;
    }
  }
  // The keys and the source badge are raised over the page (raiseChildren()).
  drawDecisionKeys(ctx, "REJECT", "APPROVE", true);
  const icon = place("TOP_MID", 0, 14, 54, 54);
  pill(ctx, icon, { fill: PROVIDER_TINT[approval.provider], border: accent, borderWidth: 2 });
  autoLabel(ctx, ">_", "CENTER", 0, -1, "m", 20, FW.white, { parent: inset(icon, 2) });
}

// ---------------------------------------------------------------- question

const QUESTION_WIDTH = 350;
const QUESTION_TEXT_WIDTH = QUESTION_WIDTH - 22 - 18 - 26 - 12;

/** buildQuestion()'s page (x 58..408 from y 100, 4 px top padding, 10 px row gap). */
export function questionLayout(ctx, state) {
  const question = state.question;
  const wizard = state.questionWizard;
  if (!question || !wizard) return null;
  const item = question.items[wizard.index];
  const x = CENTER - QUESTION_WIDTH / 2;
  let y = 100 + 4;
  const textHeight = textBlockHeight(ctx, item.text, QUESTION_WIDTH, "cjk", 22, 8);
  const blocks = [{ kind: "text", y, h: textHeight }];
  y += textHeight + 10;
  if (item.detail) {
    const detailHeight = textBlockHeight(ctx, item.detail, QUESTION_WIDTH, "cjk", 22, 6);
    blocks.push({ kind: "detail", y, h: detailHeight });
    y += detailHeight + 10;
  }
  y += 2 + 10;
  const options = item.options.map((option, index) => {
    const recommended = item.defaults.includes(index);
    const lines = wrapText(ctx, option, QUESTION_TEXT_WIDTH, "cjk", 22);
    const lastWidth = measureText(ctx, lines[lines.length - 1] ?? "", "cjk", 22);
    const recWidth = measureText(ctx, "REC", "m", 10, 1) + 14;
    const recWraps = recommended && lastWidth + 8 + recWidth > QUESTION_TEXT_WIDTH;
    const textHeight = lines.length * 24 + (recWraps ? 4 + 15 : 0);
    const h = Math.max(56, textHeight + 24);
    const rect = { x, y, w: QUESTION_WIDTH, h };
    y += h + 10;
    return { index, option, lines, recommended, recWraps, rect, textHeight };
  });
  return { question, item, x, blocks, options };
}

function drawQuestion(ctx, state) {
  clearScreen(ctx);
  const question = state.question;
  const wizard = state.questionWizard;
  if (!question) {
    drawDecisionKeys(ctx, "CLOSE", "", false);
    autoLabel(ctx, "QUESTION CLOSED", "CENTER", 0, 0, "m", 18, FW.muted);
    return;
  }
  const accent = PROVIDER_COLOR[question.provider];
  if (!question.answerable || !wizard) {
    drawDecisionKeys(ctx, "CLOSE", "", false);
    drawDecisionMeta(ctx, `${PROVIDER_UPPER[question.provider]} \u2022 QUESTION`, null, accent);
    const height = textBlockHeight(ctx, question.title, 340, "cjk", 22, 8, 4);
    label(ctx, question.title, { x: CENTER - 170, top: CENTER - 20 - height / 2, width: 340, font: "cjk", size: 22, color: FW.white, align: "center", wrap: true, lineSpace: 8, maxLines: 4 });
    autoLabel(ctx, "ANSWER ON COMPUTER", "CENTER", 0, 80, "m", 18, STATUS.red);
    autoLabel(ctx, "TAP TO OPEN IT THERE", "CENTER", 0, 110, "m", 14, FW.muted);
    return;
  }
  const layout = questionLayout(ctx, state);
  const { item } = layout;
  const last = wizard.index + 1 === question.items.length;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 100, WATCH_SIZE, 346);
  ctx.clip();
  for (const block of layout.blocks) {
    const text = block.kind === "text" ? item.text : item.detail;
    label(ctx, text, {
      x: layout.x, top: block.y, width: QUESTION_WIDTH, font: "cjk", size: 22, align: "center", wrap: true,
      color: block.kind === "text" ? FW.white : FW.muted, lineSpace: block.kind === "text" ? 8 : 6,
    });
  }
  for (const option of layout.options) {
    const selected = wizardSelected(wizard, option.index);
    pill(ctx, option.rect, { fill: selected ? accent : FW.panelRaised, radius: 28 });
    const textTop = option.rect.y + (option.rect.h - option.textHeight) / 2;
    const textX = option.rect.x + 22;
    option.lines.forEach((line, i) => label(ctx, line, { x: textX, top: textTop + i * 24, font: "cjk", size: 22, color: FW.white }));
    if (option.recommended) {
      const lastWidth = measureText(ctx, option.lines[option.lines.length - 1] ?? "", "cjk", 22);
      const recWidth = measureText(ctx, "REC", "m", 10, 1) + 14;
      const rec = option.recWraps
        ? { x: textX, y: textTop + option.lines.length * 24 + 4, w: recWidth, h: 15 }
        : { x: textX + lastWidth + 8, y: textTop + (option.lines.length - 1) * 24 + (24 - 15) / 2, w: recWidth, h: 15 };
      pill(ctx, rec, { fill: FW.white, radius: 8, fillOpacity: 0.2 });
      label(ctx, "REC", { x: rec.x + 7, top: rec.y + 2, font: "m", size: 10, color: FW.white, letterSpace: 1 });
    }
    const mark = { x: option.rect.x + option.rect.w - 18 - 26, y: option.rect.y + (option.rect.h - 26) / 2, w: 26, h: 26 };
    pill(ctx, mark, {
      fill: selected ? FW.white : null,
      border: selected ? FW.white : FW.checkEdge,
      borderWidth: 2,
      radius: item.multi ? 7 : 13,
    });
    if (selected) tick(ctx, mark.x + 13, mark.y + 13, accent);
  }
  ctx.restore();
  // addBottomFade(): a 60 px gradient into black, then a solid 20 px floor.
  const fade = ctx.createLinearGradient(0, WATCH_SIZE - 80, 0, WATCH_SIZE - 20);
  fade.addColorStop(0, "rgba(0,0,0,0)");
  fade.addColorStop(1, "rgba(0,0,0,1)");
  ctx.fillStyle = fade;
  ctx.fillRect(0, WATCH_SIZE - 80, WATCH_SIZE, 60);
  ctx.fillStyle = FW.black;
  ctx.fillRect(0, WATCH_SIZE - 20, WATCH_SIZE, 20);
  drawDecisionKeys(ctx, wizard.index > 0 ? "BACK" : "CLOSE", last ? "SUBMIT" : "NEXT", false);
  drawDecisionMeta(ctx, item.header ? `${wizard.index + 1} / ${question.items.length} \u2022` : `${wizard.index + 1} / ${question.items.length}`, item.header, accent);
}

// ---------------------------------------------------------------- voice

// app_fft/view/view.cpp: 20 bands mirrored into 40 wedges around a pink disc.
const FFT = {
  bg: "#1F1528", disc: "#F8C6E7", value: "#AE5D92", unit: "#D586BA",
  bar1: [0xc1, 0x9b, 0xff], bar2: [0xe9, 0x7a, 0xe0], bar3: [0xff, 0x66, 0xbc],
  rest: 82, max: 156, stop1: 80, stop2: 100, bands: 20, reduced: 4,
};
const BAND_WIDTHS = [20, 8, 4, 2];
const RND = [994, 285, 553, 11, 792, 707, 966, 641, 852, 827];

function mix(a, b, amount) {
  // lv_color_mix(a, b, mix): mix = 255 is all `a`.
  const t = amount / 255;
  return `rgb(${a.map((value, i) => Math.round(value * t + b[i] * (1 - t))).join(",")})`;
}

function barColor(radius) {
  if (radius < FFT.stop1) return mix(FFT.bar1, FFT.bar1, 255);
  if (radius > FFT.max) return mix(FFT.bar3, FFT.bar3, 255);
  if (radius > FFT.stop2) return mix(FFT.bar3, FFT.bar2, ((radius - FFT.stop2) * 255) / (FFT.max - FFT.stop2));
  return mix(FFT.bar2, FFT.bar1, ((radius - FFT.stop1) * 255) / (FFT.stop2 - FFT.stop1));
}

/** A plausible speech spectrum for the demo (four reduced bands, 0..1). */
export function demoSpectrum(frameTime) {
  const wave = (speed, phase) => 0.5 + 0.5 * Math.sin(frameTime * speed + phase);
  return [0.55 + 0.35 * wave(0.004, 0), 0.4 + 0.35 * wave(0.006, 1.3), 0.25 + 0.3 * wave(0.009, 2.1), 0.15 + 0.25 * wave(0.013, 0.4)];
}

function drawFft(ctx, reduced, peakHz) {
  ctx.fillStyle = FFT.bg;
  ctx.fillRect(0, 0, WATCH_SIZE, WATCH_SIZE);
  const per = FFT.bands / FFT.reduced;
  const radii = new Array(FFT.bands).fill(FFT.rest);
  for (let s = 0; s < FFT.reduced; s += 1) {
    const bandWidth = BAND_WIDTHS[s];
    const amplitude = Math.trunc((FFT.max - FFT.rest) * Math.max(0, Math.min(1, reduced[s])));
    for (let f = 0; f < bandWidth; f += 1) {
      const amplMod = Math.round(Math.cos(((f * 360) / bandWidth + 180) * Math.PI / 180) * 180) + 180;
      let t = per * s - Math.trunc(bandWidth / 2) + f;
      if (t < 0) t += FFT.bands;
      if (t >= FFT.bands) t -= FFT.bands;
      radii[t] += (amplitude * amplMod) >> 9;
    }
  }
  const step = 180 / FFT.bands;
  for (let i = 0; i < FFT.bands; i += 1) {
    const radius = radii[(i + RND[0]) % FFT.bands];
    const a = ((i * step + 90 + 1) * Math.PI) / 180;
    const b = ((i * step + 90 + step - 1) * Math.PI) / 180;
    ctx.fillStyle = barColor(radius);
    for (const sign of [1, -1]) {
      ctx.beginPath();
      ctx.moveTo(CENTER + sign * Math.cos(a) * radius, CENTER + Math.sin(a) * radius);
      ctx.lineTo(CENTER + sign * Math.cos(b) * radius, CENTER + Math.sin(b) * radius);
      ctx.lineTo(CENTER, CENTER);
      ctx.closePath();
      ctx.fill();
    }
  }
  const pulse = Math.max(0, Math.min(0.1, reduced[0] * 0.08 + reduced[1] * 0.025));
  ctx.beginPath();
  ctx.arc(CENTER, CENTER, (137 * (1 + pulse)) / 2, 0, TAU);
  ctx.fillStyle = FFT.disc;
  ctx.fill();
  const disc = { x: CENTER - 68.5, y: CENTER - 68.5, w: 137, h: 137 };
  autoLabel(ctx, String(Math.round(peakHz)), "CENTER", 0, -4, "m", 28, FFT.value, { parent: disc });
  autoLabel(ctx, "Hz", "CENTER", 0, 24, "m", 18, FFT.unit, { parent: disc });
}

function drawRecording(ctx, state, frameTime, options) {
  clearScreen(ctx);
  const understanding = state.screen === "processing";
  const reduced = understanding ? [0, 0, 0, 0] : demoSpectrum(options.freezePets ? 1200 : frameTime);
  drawFft(ctx, reduced, understanding ? 0 : 180 + reduced[0] * 140);
  drawChrome(ctx, state, "Cancel", "Finish");
  const badge = place("TOP_MID", 0, 126, 170, 34);
  pill(ctx, badge, { fill: "#171722", border: "#817F97" });
  const seconds = state.recordingSeconds;
  const status = understanding ? "UNDERSTANDING..." : `RECORDING ${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  autoLabel(ctx, status, "CENTER", 0, 0, "m", 14, "#DEDDE4", { parent: inset(badge, 1) });
  autoLabel(ctx, understanding ? "Analyzing..." : "Listening...", "BOTTOM_MID", 0, -111, "m", 18, FW.white);
  autoLabel(ctx, understanding ? "Please wait for a second" : "Tap Finish to complete", "BOTTOM_MID", 0, -82, "m", 14, FW.muted);
  if (understanding && state.recordingPartial) {
    const height = textBlockHeight(ctx, state.recordingPartial, 340, "cjk", 22);
    label(ctx, state.recordingPartial, { x: CENTER - 170, top: WATCH_SIZE - 148 - height, width: 340, font: "cjk", size: 22, color: FW.muted, align: "center", wrap: true });
  }
}

/** buildReview() in its Submitted state: the text already sits in the desktop field. */
function drawReview(ctx, state) {
  clearScreen(ctx);
  drawChrome(ctx, state, "Reset", "Enter");
  autoLabel(ctx, state.asrDraftSynced ? "SENT" : "SENDING", "TOP_MID", 0, 142, "m", 16, FW.muted);
  autoLabel(ctx, `-> ${PROVIDER_UPPER[state.currentProvider]} TASK`, "TOP_MID", 0, 162, "m", 14, FW.muted);
  ctx.save();
  ctx.beginPath();
  ctx.rect(CENTER - 175, 178, 350, 170);
  ctx.clip();
  label(ctx, state.asrDraft, { x: CENTER - 175 + 4, top: 178, width: 330, font: "cjk", size: 22, color: FW.white, wrap: true });
  ctx.restore();
}

function drawExitOverlay(ctx) {
  ctx.save();
  ctx.fillStyle = "#000000dd";
  ctx.fillRect(0, 0, WATCH_SIZE, WATCH_SIZE);
  ctx.beginPath();
  ctx.arc(CENTER, 220, 46, 0, TAU);
  ctx.strokeStyle = "#8c8fa0";
  ctx.lineWidth = 2;
  ctx.stroke();
  autoLabel(ctx, "RETURNING TO", "TOP_MID", 0, 196, "m", 14, "#c9c9d0");
  autoLabel(ctx, "NATIVE HOME", "TOP_MID", 0, 222, "m", 18, FW.white);
  ctx.restore();
}

/**
 * Draws the current screen. `pets` maps a pet asset id to
 * { frames, durations, width, height }; `options.freezePets` pins animations
 * to their first frame (screenshots).
 */
export function renderWatch(ctx, state, pets = {}, frameTime = 0, options = {}) {
  switch (state.screen) {
    case "recording":
    case "processing":
      drawRecording(ctx, state, frameTime, options);
      break;
    case "asr_review":
      drawReview(ctx, state);
      break;
    case "tasks":
      drawTasks(ctx, state);
      break;
    case "notifications":
      drawNotifications(ctx, state);
      break;
    case "settings":
      drawSettings(ctx, state);
      break;
    case "approval":
      drawApproval(ctx, state);
      break;
    case "question":
      drawQuestion(ctx, state);
      break;
    default:
      drawHome(ctx, state, pets, frameTime, options);
  }
  if (state.exitToNativeHomeRequested) drawExitOverlay(ctx);
}

function within(rect, x, y, slop = 0) {
  return x >= rect.x - slop && x <= rect.x + rect.w + slop && y >= rect.y - slop && y <= rect.y + rect.h + slop;
}

/** The firmware's handleTap() and question-row hit test, in screen coordinates. */
export function eventForTap(state, x, y, ctx = null) {
  if (state.exitToNativeHomeRequested) return { type: "native_home.acknowledge" };
  switch (state.screen) {
    case "home": {
      if (x >= 134 && x <= 332 && y >= 68 && y <= 106) {
        const localX = x - 134;
        const provider = PROVIDER_IDS[localX < 71 ? 0 : localX < 128 ? 1 : 2];
        return provider === state.currentProvider ? null : { type: "provider.select", provider };
      }
      if (x >= 133 && x <= 333 && y >= 129 && y <= 329) return { type: "pet.tap" };
      return null;
    }
    case "tasks": {
      if (x < 60 || x > 406 || y < 128) return null;
      const row = Math.floor((y - 128) / 60);
      const tasks = visibleTasks(state);
      const pages = listPageCount(tasks.length);
      const page = (state.taskPage ?? 0) >= pages ? 0 : state.taskPage ?? 0;
      const task = row < LIST_PAGE_ROWS ? tasks[page * LIST_PAGE_ROWS + row] : null;
      return task ? { type: "task.open", taskId: task.id } : null;
    }
    case "notifications": {
      let hit = -1;
      notificationLayout(state).entries.forEach((entry, index) => {
        if (x >= entry.rect.x && x <= entry.rect.x + entry.rect.w && y >= entry.rect.y - 4 && y <= entry.rect.y + entry.rect.h + 4) hit = index;
      });
      return hit >= 0 ? { type: "inbox.open", row: hit } : null;
    }
    case "approval": {
      const layout = approvalLayout(ctx, state);
      if (!layout) return null;
      for (const block of layout.blocks) {
        if (block.kind === "details" && within(block.rect, x, y, 16)) return { type: "approval.toggle_details" };
        if (block.kind === "allow" && within(block.rect, x, y)) return { type: "approval.approve_all" };
        if (block.kind === "interrupt" && within(block.rect, x, y)) return { type: "turn.interrupt" };
      }
      return null;
    }
    case "question": {
      const layout = questionLayout(ctx, state);
      if (!layout || y < 100) return null;
      const option = layout.options.find((candidate) => within(candidate.rect, x, y));
      return option ? { type: "question.toggle", option: option.index } : null;
    }
    default:
      return null;
  }
}
