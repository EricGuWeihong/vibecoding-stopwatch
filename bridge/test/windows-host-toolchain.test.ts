import assert from "node:assert/strict";
import test from "node:test";

import {
  applyPortableWindowsSdk,
  parseWindowsEnvironmentBlock,
  requireOfficialWindowsSdk,
} from "../src/firmware/windows-host-toolchain.ts";

test("parses the environment emitted by VsDevCmd", () => {
  const environment = parseWindowsEnvironmentBlock([
    "Path=C:\\VS\\bin;C:\\Windows\\System32",
    "INCLUDE=C:\\VS\\include;C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\ucrt",
    "EMPTY=",
  ].join("\r\n"));

  assert.equal(environment.Path, "C:\\VS\\bin;C:\\Windows\\System32");
  assert.equal(environment.INCLUDE,
    "C:\\VS\\include;C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\ucrt");
  assert.equal(environment.EMPTY, "");
});

test("rejects an MSVC environment without the official Windows SDK UCRT", () => {
  assert.throws(
    () => requireOfficialWindowsSdk({ INCLUDE: "C:\\VS\\include" }, () => false),
    /Microsoft Windows SDK.*UCRT/u,
  );
});

test("accepts an MSVC environment with an official Windows SDK UCRT", () => {
  const ucrt = "C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\ucrt";
  assert.equal(requireOfficialWindowsSdk(
    { INCLUDE: `C:\\VS\\include;${ucrt}` },
    (path) => path === `${ucrt}\\assert.h`,
  ), ucrt);
});

test("adds the official user-local Windows SDK NuGet layout to MSVC", () => {
  const root = "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\toolchains\\windows-sdk-nuget-10.0.26100.9169";
  const environment = applyPortableWindowsSdk(
    { INCLUDE: "C:\\VS\\include", LIB: "C:\\VS\\lib", PATH: "C:\\VS\\bin" },
    root,
    () => true,
  );

  assert.match(environment.INCLUDE ?? "", /c\\Include\\10\.0\.26100\.0\\ucrt/u);
  assert.match(environment.INCLUDE ?? "", /c\\Include\\10\.0\.26100\.0\\shared/u);
  assert.match(environment.LIB ?? "", /c\\ucrt\\x64/u);
  assert.match(environment.LIB ?? "", /c\\um\\x64/u);
  assert.match(environment.PATH ?? "", /c\\bin\\10\.0\.26100\.0\\x64/u);
  assert.match(requireOfficialWindowsSdk(environment, () => true), /windows-sdk-nuget/u);
});
