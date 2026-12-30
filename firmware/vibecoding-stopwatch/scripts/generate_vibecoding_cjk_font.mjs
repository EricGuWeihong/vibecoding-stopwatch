#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Reproducibly generate the compact CJK font used for Bridge-provided titles.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const converter = process.argv[2];
if (!converter) {
  throw new Error("usage: generate_vibecoding_cjk_font.mjs <lv_font_conv.js> [size] [bpp]");
}

const decoder = new TextDecoder("gb18030", { fatal: true });
const characters = new Set("，。！？：；、“”‘’（）《》【】—…·");
// GB2312 level 1 only (leads 0xB0-0xD7, 3755 常用字). Level 2 (0xD8-0xF7) adds
// 3008 次常用字 - rare surnames, place names and classical terms - for 44.5% of
// the glyph data, and none of it appears in spoken coding instructions. The
// space buys the BLE transport, which decides whether the Watch works at all on
// a network with client isolation. There is no Traditional Chinese to trim: the
// source face is SourceHanSansSC and GB2312 is Simplified-only.
for (let lead = 0xb0; lead <= 0xd7; lead += 1) {
  for (let trail = 0xa1; trail <= 0xfe; trail += 1) {
    try {
      const decoded = decoder.decode(Uint8Array.of(lead, trail));
      for (const character of decoded) {
        const codepoint = character.codePointAt(0);
        if (codepoint >= 0x4e00 && codepoint <= 0x9fff) {
          characters.add(character);
        }
      }
    } catch {
      // Undefined GB2312 cells are intentionally skipped.
    }
  }
}

const projectRoot = resolve(import.meta.dirname, "..");
const sourceFont = resolve(projectRoot,
  "components/lvgl/scripts/built_in_font/SourceHanSansSC-Normal.otf");
// The review transcript needs a larger face than the compact title font.
const size = process.argv[3] ?? "18";
// 1 bpp drew hard, stair-stepped edges on the Watch; the shipped face is 4 bpp
// (`<converter> 22 4`). Without a third argument the output stays 1 bpp.
const bpp = process.argv[4] ?? "1";
if (!["1", "2", "4", "8"].includes(bpp)) {
  throw new Error(`unsupported bpp ${bpp}: use 1, 2, 4 or 8`);
}
const output = resolve(projectRoot, `main/assets/fonts/vibecoding_cjk_${size}.c`);
const workingDirectory = dirname(sourceFont);
const fontName = `vibecoding_cjk_${size}`;
const fallback = "lv_font_montserrat_18";

// lv_font_conv 1.5.2, the latest on npm, has neither --lv-font-name nor
// --lv-fallback and still writes the LVGL 8 `cache` member, which LVGL 9 removed.
// Newer converters are used as they are; with 1.5.2 the two flags are dropped
// (the name already comes from the output file) and the descriptor block is
// rewritten into exactly what the newer converter emits.
const help = spawnSync(process.execPath, [resolve(converter), "--help"], { encoding: "utf8" });
const modernConverter = help.status === 0 && help.stdout.includes("--lv-fallback");
const nameFlags = ["--lv-font-name", fontName, "--lv-fallback", fallback];

const result = spawnSync(process.execPath, [
  resolve(converter),
  "--size", size,
  "--bpp", bpp,
  // sdkconfig leaves CONFIG_LV_USE_FONT_COMPRESSED off, so anti-aliased glyphs
  // must be stored raw: LVGL cannot draw the RLE format lv_font_conv defaults to.
  ...(bpp === "1" ? [] : ["--no-compress"]),
  "--format", "lvgl",
  "--font", relative(workingDirectory, sourceFont),
  "--symbols", [...characters].sort().join(""),
  "--no-kerning",
  ...(modernConverter ? nameFlags : []),
  "--lv-include", "lvgl.h",
  // Forward slashes keep the recorded command identical on Windows and POSIX.
  "-o", relative(workingDirectory, output).replaceAll("\\", "/"),
], { cwd: workingDirectory, stdio: "inherit" });

if (result.status !== 0) {
  throw new Error(`lv_font_conv failed with status ${String(result.status)}`);
}

if (!modernConverter) {
  let source = readFileSync(output, "utf8");
  const replaceOnce = (pattern, replacement) => {
    const matches = source.match(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`)) ?? [];
    if (matches.length !== 1) {
      throw new Error(`lv_font_conv output did not match ${String(pattern)} exactly once (${matches.length})`);
    }
    source = source.replace(pattern, replacement);
  };
  replaceOnce(/^( \* Opts: .*?) --lv-include /mu,
    `$1 ${nameFlags.join(" ")} --lv-include `);
  replaceOnce(/^( \* Opts: .*)$/mu,
    "$1\n * Descriptor block rewritten for LVGL 9 by scripts/generate_vibecoding_cjk_font.mjs (lv_font_conv < 1.5.3)");
  replaceOnce(/#if LV_VERSION_CHECK\(8, 0, 0\)\n\/\*Store all the custom data of the font\*\/\nstatic  lv_font_fmt_txt_glyph_cache_t cache;\nstatic const lv_font_fmt_txt_dsc_t font_dsc = \{\n#else/u,
    "#if LVGL_VERSION_MAJOR == 8\n/*Store all the custom data of the font*/\nstatic  lv_font_fmt_txt_glyph_cache_t cache;\n#endif\n\n" +
    "#if LVGL_VERSION_MAJOR >= 8\nstatic const lv_font_fmt_txt_dsc_t font_dsc = {\n#else");
  replaceOnce(/#if LV_VERSION_CHECK\(8, 0, 0\)\n    \.cache = &cache\n#endif\n\};/u,
    `#if LVGL_VERSION_MAJOR == 8\n    .cache = &cache\n#endif\n};\n\nextern const lv_font_t ${fallback};\n`);
  replaceOnce(new RegExp(`#if LV_VERSION_CHECK\\(8, 0, 0\\)\\nconst lv_font_t ${fontName} = \\{`, "u"),
    `#if LVGL_VERSION_MAJOR >= 8\nconst lv_font_t ${fontName} = {`);
  replaceOnce(/    \.dsc = &font_dsc           (\/\*.*\*\/)\n\};/u,
    `    .dsc = &font_dsc,          $1\n#if LV_VERSION_CHECK(8, 2, 0) || LVGL_VERSION_MAJOR >= 9\n` +
    `    .fallback = &${fallback},\n#endif\n    .user_data = NULL,\n};`);
  writeFileSync(output, source);
}
