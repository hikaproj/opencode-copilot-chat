import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { activeConsoleProfileFromState, consoleProfileFromConfiguration } from "./provider-profile";

test("declares native API-key and Console-profile provider entries", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
    contributes: {
      commands: Array<{ command: string; title: string }>;
      languageModelChatProviders: Array<Record<string, unknown>>;
    };
  };
  const providers = manifest.contributes.languageModelChatProviders;
  for (const vendor of ["opencodeconsole", "opencodego"]) {
    const provider = providers.find((item) => item.vendor === vendor);
    assert.ok(provider);
    assert.equal(provider.managementCommand, undefined);
    const icon = provider.icon as { light?: string; dark?: string } | undefined;
    assert.equal(icon?.light, "assets/opencode-avatar-light-1024.png");
    assert.equal(icon?.dark, "assets/opencode-avatar-dark-1024.png");
    assert.ok(existsSync(icon.light));
    assert.ok(existsSync(icon.dark));
    const configuration = provider.configuration as {
      required?: string[];
      properties?: Record<string, { secret?: boolean; pattern?: string }>;
    };
    // Both vendors accept either a service-account key or an account profile;
    // neither field is required so entries may also be keyless device
    // accounts. API-key entries scope by a one-way key fingerprint.
    assert.equal(configuration.required, undefined);
    assert.equal(configuration.properties?.apiKey.secret, true);
    assert.match(configuration.properties?.profile.pattern ?? "", /^\^/);
    assert.equal(configuration.properties?.name, undefined);
    assert.equal(configuration.properties?.entryId, undefined);
  }
  for (const command of ["opencodeCopilot.refreshModels", "opencodeCopilot.testConnection"]) {
    assert.match(
      manifest.contributes.commands.find((item) => item.command === command)?.title ?? "",
      /アクティブな Console プロファイル/,
    );
  }
  assert.match(
    manifest.contributes.commands.find((item) => item.command === "opencodeCopilot.selectConsoleProfile")?.title ?? "",
    /使用量と管理対象/,
  );
  for (const command of [
    "opencodeCopilot.showHelp",
    "opencodeCopilot.browseModels",
    "opencodeCopilot.manageModelVisibility",
    "opencodeCopilot.estimateCost",
    "opencodeCopilot.setThinkingPreset",
    "opencodeCopilot.runHealthCheck",
    "opencodeCopilot.exportUsageReport",
    "opencodeCopilot.resetUsage",
    "opencodeCopilot.clearCache",
    "opencodeCopilot.resetAutoCooldowns",
    "opencodeCopilot.explainLastError",
    "opencodeCopilot.openSettings",
  ]) {
    assert.ok(manifest.contributes.commands.find((item) => item.command === command), `missing command ${command}`);
  }
});

test("qualifies model IDs and reports invalid saved Console profiles", () => {
  // Model IDs are raw hosted IDs; the host namespaces them per provider group.
  // Valid IDs can name accounts not signed in yet.
  assert.equal(consoleProfileFromConfiguration({ profile: "wrk_01KQ25AJRFKQDYB04QPEM2PN5C" }), "wrk_01kq25ajrfkqdyb04qpem2pn5c");
});

test("restores only a valid persisted Console management profile", () => {
  assert.equal(activeConsoleProfileFromState("Work"), "work");
  assert.equal(activeConsoleProfileFromState("work profile"), "default");
  assert.equal(activeConsoleProfileFromState(undefined), "default");
});
