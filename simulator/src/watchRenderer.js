import { WATCH_UI_TOKENS, clampRatio, providerColor, tasksForProvider } from "../../shared/watch-ui/index.ts";

const TAU = Math.PI * 2;
const FONT = '"Montserrat", "SF Pro Display", "Segoe UI", sans-serif';

function roundedRect(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
}

function text(ctx, value, x, y, size, color = "#fff", align = "center", weight = 500) {
  ctx.save();
  ctx.font = `${weight} ${size}px ${FONT}`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillText(value, x, y);
  ctx.restore();
}

function arc(ctx, x, y, radius, start, end, color, width, glow = 0) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, radius, start, end);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  if (glow) {
    ctx.shadowColor = color;
    ctx.shadowBlur = glow;
  }
  ctx.stroke();
  ctx.restore();
}

function drawChevron(ctx, x, y, direction) {
  const delta = direction === "down" ? 6 : -6;
  ctx.save();
  ctx.strokeStyle = "#74738f";
  ctx.lineWidth = 5;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(x - 16, y - delta / 2);
  ctx.lineTo(x, y + delta / 2);
  ctx.lineTo(x + 16, y - delta / 2);
  ctx.stroke();
  ctx.restore();
}

function drawProviderSwitcher(ctx, state) {
  const codexSelected = state.currentProvider === "codex";
  const segments = codexSelected
    ? [
        { provider: "codex", label: "Codex", x: 174, width: 82, selected: true },
        { provider: "claude", label: String(state.providers.claude.attentionCount), x: 260, width: 32, selected: false },
      ]
    : [
        { provider: "codex", label: String(state.providers.codex.attentionCount), x: 169, width: 32, selected: false },
        { provider: "claude", label: "Claude", x: 205, width: 92, selected: true },
      ];
  const shellX = codexSelected ? 171 : 166;
  const shellWidth = codexSelected ? 124 : 134;
  roundedRect(ctx, shellX, 68, shellWidth, 38, 19);
  ctx.fillStyle = "rgba(24, 25, 34, 0.9)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255,255,255,0.12)";
  ctx.lineWidth = 1;
  ctx.stroke();

  for (const segment of segments) {
    const color = providerColor(segment.provider);
    roundedRect(ctx, segment.x, 71, segment.width, 32, 16);
    ctx.fillStyle = color;
    ctx.fill();
    text(ctx, segment.label, segment.x + segment.width / 2, 87, segment.selected ? 15 : 14,
      "#07090c", "center", segment.selected ? 800 : 850);
  }
}

function shoulderLabels(screen) {
  switch (screen) {
    case "recording":
    case "processing":
      return ["Cancel", screen === "recording" ? "Finish" : "Wait"];
    case "asr_review":
      return ["Delete", "Input"];
    case "tasks":
      return ["Back", "Open"];
    case "notifications":
      return ["Close", "Review"];
    case "settings":
      return ["Close", "Open"];
    case "approval":
      return ["Reject", "Approve"];
    default:
      return ["Task", "Voice"];
  }
}

function drawShoulders(ctx, state) {
  const [leftLabel, rightLabel] = shoulderLabels(state.screen);
  const labelY = state.screen === "tasks" || state.screen === "notifications" || state.screen === "settings" || state.screen === "approval" ? 102 : 112;
  arc(ctx, 233, 233, 205, 3.73, 4.04, WATCH_UI_TOKENS.shoulder.left, WATCH_UI_TOKENS.shoulderStrokeWidth, 7);
  arc(ctx, 233, 233, 205, 5.38, 5.69, WATCH_UI_TOKENS.shoulder.right, WATCH_UI_TOKENS.shoulderStrokeWidth, 7);
  text(ctx, leftLabel, 111, labelY, 16, "#fff", "center", 650);
  text(ctx, rightLabel, 355, labelY, 16, "#fff", "center", 650);
}

function drawBattery(ctx, state) {
  text(ctx, `${state.batteryCharging ? "⚡ " : ""}${state.batteryPercent}%`, 233, 418, 18, "#fff", "center", 650);
  drawChevron(ctx, 233, 442, "up");
}

function drawBase(ctx, state, options = {}) {
  ctx.clearRect(0, 0, 466, 466);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, 466, 466);
  ctx.save();
  ctx.beginPath();
  ctx.arc(233, 233, 232.25, 0, TAU);
  ctx.strokeStyle = "#4d5260";
  ctx.lineWidth = 0.75;
  ctx.stroke();
  ctx.restore();
  text(ctx, state.timeText, 233, 25, 18, "#fff", "center", 600);
  if (options.topHandle !== false) drawChevron(ctx, 233, 49, "down");
  if (options.providers !== false) drawProviderSwitcher(ctx, state);
  if (options.shoulders !== false) drawShoulders(ctx, state);
  drawBattery(ctx, state);
}

function drawQuotaArc(ctx, quota, side, color) {
  const radius = 204;
  const start = side === "left" ? 2.34 : -0.45;
  const end = side === "left" ? 3.55 : 0.92;
  arc(ctx, 233, 233, radius, start, end, "#c7c9ce", 6.5);
  if (quota.mode === "remaining") {
    const ratio = clampRatio(quota.remainingRatio);
    if (side === "left") {
      // The left arc's start is its lower endpoint; fill remaining capacity
      // from bottom to top so consumed gray stays above it.
      arc(ctx, 233, 233, radius, start, start + (end - start) * ratio, color, 7.5, 4);
    } else {
      const visibleStart = start + (end - start) * (1 - ratio);
      arc(ctx, 233, 233, radius, visibleStart, end, color, 7.5, 4);
    }
  } else if (quota.mode === "counter") {
    arc(ctx, 233, 233, radius, start, end, color, 5.5, 3);
  }

  const [value, qualifier = ""] = quota.valueText.split(" ", 2);
  const x = side === "left" ? 59 : 407;
  const labelColor = quota.mode === "unavailable" ? "#9b9da6" : color;
  text(ctx, quota.label, x, 220, 12, labelColor, "center", 600);
  text(ctx, value, x, 243, 16, labelColor, "center", 800);
  if (qualifier) text(ctx, qualifier, x, 266, 12, labelColor, "center", 600);
}

function drawHome(ctx, state, petImages, frameTime) {
  drawBase(ctx, state);
  const provider = state.providers[state.currentProvider];
  const petImage = petImages[provider.pet.assetId];
  const color = providerColor(state.currentProvider);
  drawQuotaArc(ctx, provider.leftQuota, "left", color);
  drawQuotaArc(ctx, provider.rightQuota, "right", color);
  const reacting = state.petReaction === "happy";
  const pulse = reacting ? Math.abs(Math.sin(frameTime / 165)) : 0;
  const petWidth = 196 + pulse * 14;
  const petHeight = provider.pet.spriteSheet
    ? petWidth * provider.pet.spriteSheet.cellHeight / provider.pet.spriteSheet.cellWidth
    : petWidth;
  const petX = 233 - petWidth / 2;
  const petY = 118 - pulse * 6 - (petHeight - 212) / 2;
  if (petImage?.complete) {
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.shadowColor = color;
    ctx.shadowBlur = 18;
    if (provider.pet.spriteSheet) {
      const sprite = provider.pet.spriteSheet;
      ctx.drawImage(petImage, 0, 0, sprite.cellWidth, sprite.cellHeight, petX, petY, petWidth, petHeight);
    } else {
      ctx.drawImage(petImage, petX, petY, petWidth, petHeight);
    }
    ctx.restore();
  }
  const reactions = provider.pet.interactionPhrases.length > 0
    ? provider.pet.interactionPhrases
    : ["READY!"];
  const status = reacting
    ? reactions[(Math.max(1, state.petReactionCount) - 1) % reactions.length]
    : `${provider.activeCount} RUNNING`;
  text(ctx, status, 233, 326, 17, reacting ? color : "#fff", "center", reacting ? 650 : 550);
}

function fftLength(index, time) {
  const primary = Math.sin(index * 1.73 + time * 0.003) * 0.5 + 0.5;
  const secondary = Math.sin(index * 0.39 - time * 0.0017) * 0.5 + 0.5;
  return 17 + primary * 29 + secondary * 14;
}

function drawRecording(ctx, state, frameTime) {
  drawBase(ctx, state);
  roundedRect(ctx, 151, 126, 164, 32, 16);
  ctx.fillStyle = "#171722dd";
  ctx.fill();
  ctx.strokeStyle = "#817f97";
  ctx.lineWidth = 0.8;
  ctx.stroke();
  const minutes = Math.floor(state.recordingSeconds / 60).toString().padStart(2, "0");
  const seconds = (state.recordingSeconds % 60).toString().padStart(2, "0");
  text(ctx, `RECORDING ${minutes}:${seconds}`, 233, 143, 14, "#dedde4", "center", 500);

  const centerX = 233;
  const centerY = 255;
  const inner = 42;
  for (let i = 0; i < 64; i += 1) {
    const angle = -Math.PI / 2 + (i / 64) * TAU;
    const length = fftLength(i, frameTime);
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(centerX + cos * (inner + 6), centerY + sin * (inner + 6));
    ctx.lineTo(centerX + cos * (inner + length), centerY + sin * (inner + length));
    ctx.strokeStyle = "#16e9ef";
    ctx.lineWidth = WATCH_UI_TOKENS.fftStrokeWidth;
    ctx.lineCap = "round";
    ctx.shadowColor = "#16e9ef";
    ctx.shadowBlur = 4;
    ctx.stroke();
    ctx.restore();
  }
  arc(ctx, centerX, centerY, inner, 0, TAU, "#66d7ff", 2, 6);
  ctx.save();
  ctx.beginPath();
  ctx.arc(centerX, centerY, 3.5, 0, TAU);
  ctx.fillStyle = "#ffd51f";
  ctx.shadowColor = "#ffd51f";
  ctx.shadowBlur = 9;
  ctx.fill();
  ctx.restore();
  text(ctx, "Listening…", 233, 349, 17, "#d7d5da", "center", 500);
}

function drawProcessing(ctx, state, frameTime) {
  drawBase(ctx, state);
  const pulse = 48 + Math.sin(frameTime / 240) * 7;
  arc(ctx, 233, 244, pulse, 0, TAU, providerColor(state.currentProvider), 3, 12);
  text(ctx, "ASR PROCESSING", 233, 225, 17, "#fff", "center", 600);
  text(ctx, "Structuring your request…", 233, 270, 14, "#aaa9b5", "center", 450);
}

function wrapText(ctx, value, maxWidth) {
  const words = value.split(/\s+/);
  const lines = [];
  let line = "";
  words.forEach((word) => {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  });
  if (line) lines.push(line);
  return lines;
}

function drawAsrReview(ctx, state) {
  drawBase(ctx, state);
  text(ctx, "ASR READY", 233, 156, 15, "#aaa9b5", "center", 500);
  ctx.save();
  ctx.font = `500 19px ${FONT}`;
  const lines = wrapText(ctx, state.asrDraft, 350).slice(0, 6);
  lines.forEach((line, index) => text(ctx, line, 61, 196 + index * 32, 19, "#fff", "left", 500));
  ctx.restore();
  roundedRect(ctx, 423, 170, 5, 176, 3);
  ctx.fillStyle = "#3a3a3f";
  ctx.fill();
  roundedRect(ctx, 423, 170, 5, 42, 3);
  ctx.fillStyle = "#ededf0";
  ctx.fill();
  text(ctx, state.asrDraftSynced ? "DRAFT SYNCED" : "SYNCING DRAFT", 233, 380, 13, "#88899a", "center", 500);
}

function statusColor(status) {
  return WATCH_UI_TOKENS.status[status];
}

function drawDrawerPanel(ctx) {
  ctx.save();
  const glass = ctx.createLinearGradient(30, 52, 436, 380);
  glass.addColorStop(0, "#252943f0");
  glass.addColorStop(1, "#10131eee");
  roundedRect(ctx, 29, 49, 408, 326, 54);
  ctx.fillStyle = glass;
  ctx.shadowColor = "#5867bc";
  ctx.shadowBlur = 15;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "#6872aa";
  ctx.stroke();
  ctx.restore();
}

function drawTasks(ctx, state) {
  drawBase(ctx, state, { providers: false, shoulders: false });
  drawDrawerPanel(ctx);
  drawChevron(ctx, 233, 49, "down");
  drawShoulders(ctx, state);
  text(ctx, "TASKS", 233, 82, 22, "#fff", "center", 560);
  const visibleTasks = tasksForProvider(state.tasks, state.currentProvider).slice(0, 4);
  visibleTasks.forEach((task, index) => {
    const y = 128 + index * 60;
    const selected = task.id === state.selectedTaskId;
    roundedRect(ctx, 67, y, 334, 53, 26);
    ctx.fillStyle = selected ? "#24283cee" : "#10131ee8";
    ctx.fill();
    ctx.lineWidth = selected ? 1.4 : 0.8;
    ctx.strokeStyle = selected ? "#aeb2c5" : "#596080";
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(87, y + 27, 6, 0, TAU);
    ctx.fillStyle = statusColor(task.status);
    ctx.fill();
    text(ctx, task.title, 105, y + 27, 18, "#fff", "left", 560);
  });
}

function notificationActionLabel(action) {
  switch (action) {
    case "approved_all": return "APPROVED ALL";
    case "approved": return "APPROVED";
    case "rejected": return "REJECTED";
    default: return "INTERRUPTED";
  }
}

function notificationActionColor(action) {
  if (action === "approved" || action === "approved_all") return WATCH_UI_TOKENS.status.done;
  return WATCH_UI_TOKENS.status.attention;
}

function drawNotifications(ctx, state) {
  drawBase(ctx, state, { providers: false, shoulders: false, topHandle: false });
  drawDrawerPanel(ctx);
  drawChevron(ctx, 233, 49, "up");
  drawShoulders(ctx, state);
  text(ctx, "NOTIFICATIONS", 233, 82, 20, "#fff", "center", 580);
  state.notifications.slice(0, 4).forEach((notice, index) => {
    const y = 128 + index * 60;
    roundedRect(ctx, 67, y, 334, 53, 26);
    ctx.fillStyle = "#10131ee8";
    ctx.fill();
    ctx.lineWidth = 0.8;
    ctx.strokeStyle = "#596080";
    ctx.stroke();
    ctx.fillStyle = providerColor(notice.provider);
    roundedRect(ctx, 79, y + 11, 4, 31, 2);
    ctx.fill();
    text(ctx, notice.title, 99, y + 18, 16, "#fff", "left", 540);
    text(ctx, notice.timeText, 379, y + 17, 12, "#8f91a1", "right", 500);
    text(ctx, notificationActionLabel(notice.action), 99, y + 37, 11, notificationActionColor(notice.action), "left", 650);
  });
}

function drawSettings(ctx, state) {
  drawBase(ctx, state, { providers: false, shoulders: false });
  drawDrawerPanel(ctx);
  drawChevron(ctx, 233, 49, "down");
  drawShoulders(ctx, state);
  text(ctx, "SETTINGS", 233, 82, 21, "#fff", "center", 560);
  const rows = [
    ["CONNECTION", "WI-FI"],
    ["VOICE / ASR", "BAILIAN"],
    ["DICTIONARY", "12 TERMS"],
    ["DISPLAY / POWER", "AUTO"],
  ];
  rows.forEach(([label, value], index) => {
    const y = 128 + index * 60;
    roundedRect(ctx, 67, y, 334, 53, 26);
    ctx.fillStyle = "#10131ee8";
    ctx.fill();
    ctx.lineWidth = 0.8;
    ctx.strokeStyle = "#596080";
    ctx.stroke();
    text(ctx, label, 92, y + 27, 15, "#fff", "left", 550);
    text(ctx, value, 377, y + 27, 12, "#aaa9b5", "right", 500);
  });
}

function drawApproval(ctx, state) {
  drawBase(ctx, state, { providers: false, shoulders: false });
  const approval = state.approval;
  drawDrawerPanel(ctx);
  drawChevron(ctx, 233, 49, "down");
  drawShoulders(ctx, state);
  text(ctx, approval?.provider.toUpperCase() ?? "APPROVAL", 233, 81, 14, providerColor(approval?.provider ?? state.currentProvider), "center", 650);
  text(ctx, approval?.title ?? "Approval required", 233, 137, 22, "#fff", "center", 600);
  text(ctx, approval?.detail ?? "Review the request on your computer.", 233, 178, 13, "#b3b1bd", "center", 450);

  roundedRect(ctx, 92, 218, 282, 45, 22);
  ctx.fillStyle = approval?.allowApproveAll ? "#173b2cea" : "#15161bea";
  ctx.fill();
  ctx.strokeStyle = approval?.allowApproveAll ? WATCH_UI_TOKENS.shoulder.right : "#484850";
  ctx.lineWidth = 1;
  ctx.stroke();
  text(ctx, approval?.allowApproveAll ? "APPROVAL ALL" : "APPROVAL ALL · UNAVAILABLE", 233, 241, 14, approval?.allowApproveAll ? "#fff" : "#77777f", "center", 600);

  roundedRect(ctx, 92, 279, 282, 45, 22);
  ctx.fillStyle = "#321f24e8";
  ctx.fill();
  ctx.strokeStyle = WATCH_UI_TOKENS.status.attention;
  ctx.lineWidth = 1;
  ctx.stroke();
  text(ctx, "INTERRUPT TASK", 233, 302, 14, "#fff", "center", 600);
}

function drawExitOverlay(ctx) {
  ctx.save();
  ctx.fillStyle = "#000000dd";
  ctx.fillRect(0, 0, 466, 466);
  arc(ctx, 233, 220, 46, 0, TAU, "#8c8fa0", 2, 8);
  text(ctx, "RETURNING TO", 233, 207, 14, "#c9c9d0", "center", 550);
  text(ctx, "NATIVE HOME", 233, 232, 18, "#fff", "center", 650);
  ctx.restore();
}

export function renderWatch(ctx, state, petImages, frameTime = performance.now()) {
  switch (state.screen) {
    case "recording":
      drawRecording(ctx, state, frameTime);
      break;
    case "processing":
      drawProcessing(ctx, state, frameTime);
      break;
    case "asr_review":
      drawAsrReview(ctx, state);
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
    default:
      drawHome(ctx, state, petImages, frameTime);
  }
  if (state.exitToNativeHomeRequested) drawExitOverlay(ctx);
}

export function eventForTap(state, x, y) {
  if (state.exitToNativeHomeRequested) return { type: "native_home.acknowledge" };
  if (y < 60) return state.screen === "notifications" ? { type: "drawer.close" } : { type: "drawer.pull_down" };
  if (y > 404) return state.screen === "settings" ? { type: "drawer.close" } : { type: "drawer.pull_up" };
  if (state.screen === "home" && y >= 68 && y <= 106) {
    const codexSelected = state.currentProvider === "codex";
    if (x >= (codexSelected ? 171 : 166) && x < (codexSelected ? 258 : 203)) {
      return { type: "provider.select", provider: "codex" };
    }
    if (x >= (codexSelected ? 258 : 203) && x <= (codexSelected ? 295 : 300)) {
      return { type: "provider.select", provider: "claude" };
    }
  }
  if (y < 154 && x < 150) return { type: "shoulder.left" };
  if (y < 154 && x > 316) return { type: "shoulder.right" };
  if (state.screen === "home" && x >= 133 && x <= 333 && y >= 129 && y <= 329) {
    return { type: "pet.tap" };
  }
  if (state.screen === "tasks") {
    const index = Math.floor((y - 128) / 60);
    const task = tasksForProvider(state.tasks, state.currentProvider)[index];
    const rowTop = 128 + index * 60;
    if (task && x >= 67 && x <= 401 && y >= rowTop && y <= rowTop + 53) {
      return { type: "task.open", taskId: task.id };
    }
  }
  if (state.screen === "notifications") {
    const index = Math.floor((y - 128) / 60);
    const notification = state.notifications[index];
    const rowTop = 128 + index * 60;
    if (notification && x >= 67 && x <= 401 && y >= rowTop && y <= rowTop + 53) {
      return { type: "notification.open", notificationId: notification.id };
    }
  }
  if (state.screen === "approval") {
    if (y >= 218 && y <= 265) return { type: "approval.approve_all" };
    if (y >= 279 && y <= 326) return { type: "turn.interrupt" };
  }
  return null;
}
