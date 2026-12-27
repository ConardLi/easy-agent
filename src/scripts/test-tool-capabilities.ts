/**
 * Tool capability declarations, dynamic target extractors, display metadata,
 * MCP advisory hint mapping, and conservative validation tests.
 *
 * Verifies:
 * - 100% of built-in tools declare valid capabilities and display metadata,
 *   and every declared target/summary key exists in the tool's inputSchema.
 * - Model-visible API tool parameters never leak capability/render metadata.
 * - Minimal examples for every capability type, Plan Mode policy, and render kind.
 * - Dynamic target extraction for paths, commands, URLs/domains, and rule targets.
 * - Missing, invalid, conflicting, and unknown tool declarations degrade
 *   conservatively with structured diagnostics.
 * - MCP annotations map to non-authoritative advisory hints and never bypass
 *   existing permission rules or approval checks.
 *
 * Run: node --import tsx src/scripts/test-tool-capabilities.ts
 */

import assert from "node:assert/strict";
import { checkPermission } from "../permissions/permissions.js";
import { fetchToolsForConnection } from "../services/mcp/fetchTools.js";
import type { ConnectedMcpServer } from "../types/mcp.js";
import type { Tool } from "../tools/Tool.js";
import { toolToApiParam } from "../tools/Tool.js";
import {
  capabilitiesFromMcpAnnotations,
  CONSERVATIVE_TOOL_CAPABILITIES,
  DEFAULT_TOOL_RENDER,
  extractToolPermissionTargets,
  resolveToolMetadata,
  resolveToolMetadataByName,
  type ToolCapabilities,
  type ToolRenderMetadata,
} from "../tools/capabilities.js";
import { getRegisteredTools } from "../tools/index.js";

let passed = 0;
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${label}`);
}

function makeStubTool(overrides: {
  name?: string;
  isReadOnly?: boolean;
  capabilities?: unknown;
  render?: unknown;
  inputSchema?: Tool["inputSchema"];
}): Tool {
  return {
    name: overrides.name ?? "CustomTool",
    description: "Stub tool for capability validation",
    inputSchema: overrides.inputSchema ?? { type: "object", properties: {} },
    isReadOnly: () => overrides.isReadOnly ?? false,
    isEnabled: () => true,
    call: async () => ({ content: "ok" }),
    ...(overrides.capabilities !== undefined ? { capabilities: overrides.capabilities as ToolCapabilities } : {}),
    ...(overrides.render !== undefined ? { render: overrides.render as ToolRenderMetadata } : {}),
  };
}

async function main(): Promise<void> {
  const builtins = getRegisteredTools();

  console.log("\n[1] built-in tool coverage & schema invariance");

  await check("every registered built-in tool declares valid capabilities and render metadata", () => {
    assert.ok(builtins.length >= 28, `expected at least 28 built-in tools, got ${builtins.length}`);
    for (const tool of builtins) {
      const resolved = resolveToolMetadata(tool);
      assert.equal(
        resolved.valid,
        true,
        `${tool.name} failed metadata validation: ${JSON.stringify(resolved.diagnostics)}`,
      );
      assert.equal(resolved.conservativeFallback, false, `${tool.name} unexpectedly used conservative fallback`);
      assert.deepEqual(resolved.diagnostics, [], `${tool.name} emitted diagnostics`);

      const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
      for (const pathKey of resolved.capabilities.targets.pathKeys ?? []) {
        assert.ok(pathKey in properties, `${tool.name}: target pathKey "${pathKey}" missing from inputSchema`);
      }
      if (resolved.capabilities.targets.commandKey) {
        assert.ok(
          resolved.capabilities.targets.commandKey in properties,
          `${tool.name}: commandKey "${resolved.capabilities.targets.commandKey}" missing from inputSchema`,
        );
      }
      if (resolved.capabilities.targets.urlKey) {
        assert.ok(
          resolved.capabilities.targets.urlKey in properties,
          `${tool.name}: urlKey "${resolved.capabilities.targets.urlKey}" missing from inputSchema`,
        );
      }
      if (resolved.capabilities.targets.domainKey) {
        assert.ok(
          resolved.capabilities.targets.domainKey in properties,
          `${tool.name}: domainKey "${resolved.capabilities.targets.domainKey}" missing from inputSchema`,
        );
      }
      if (resolved.capabilities.targets.ruleTargetKey) {
        assert.ok(
          resolved.capabilities.targets.ruleTargetKey in properties,
          `${tool.name}: ruleTargetKey "${resolved.capabilities.targets.ruleTargetKey}" missing from inputSchema`,
        );
      }
      if (resolved.render.summaryKey) {
        assert.ok(
          resolved.render.summaryKey in properties,
          `${tool.name}: render.summaryKey "${resolved.render.summaryKey}" missing from inputSchema`,
        );
      }
    }
  });

  await check("model-visible tool API params do not leak capabilities or render metadata", () => {
    for (const tool of builtins) {
      const apiParam = toolToApiParam(tool) as unknown as Record<string, unknown>;
      assert.equal("capabilities" in apiParam, false, `${tool.name} leaked capabilities into API param`);
      assert.equal("render" in apiParam, false, `${tool.name} leaked render into API param`);
      assert.deepEqual(Object.keys(apiParam).sort(), ["description", "input_schema", "name"]);
    }
  });

  console.log("\n[2] capability kinds & dynamic target extraction");

  await check("every capability kind, Plan Mode policy, and render kind is represented", () => {
    const resolvedAll = builtins.map((tool) => resolveToolMetadata(tool));
    assert.ok(resolvedAll.some((r) => r.capabilities.reads === "workspace"));
    assert.ok(resolvedAll.some((r) => r.capabilities.reads === "any"));
    assert.ok(resolvedAll.some((r) => r.capabilities.writes === "workspace"));
    assert.ok(resolvedAll.some((r) => r.capabilities.writes === "any"));
    assert.ok(resolvedAll.some((r) => r.capabilities.exec === "shell"));
    assert.ok(resolvedAll.some((r) => r.capabilities.network === true));
    assert.ok(resolvedAll.some((r) => typeof r.capabilities.network === "object" && r.capabilities.network.urlKey));
    assert.ok(resolvedAll.some((r) => r.capabilities.coordination === true));

    assert.deepEqual(
      resolvedAll.filter((r) => r.capabilities.commandSyntax === "posix").map((r) => r.toolName),
      ["Bash"],
      "only Bash declares a parsed command syntax",
    );
    assert.deepEqual(
      resolvedAll.filter((r) => r.capabilities.alwaysAsk).map((r) => r.toolName),
      ["EnterPlanMode", "ConnectModel"],
    );

    const planPolicies = new Set(resolvedAll.map((r) => r.capabilities.planModeAllowed));
    for (const expected of [true, false, "read_only_command", "plan_file_only", "ask"] as const) {
      assert.ok(planPolicies.has(expected), `expected Plan Mode policy ${JSON.stringify(expected)} among built-ins`);
    }

    const renderKinds = new Set(resolvedAll.map((r) => r.render.kind));
    for (const expected of ["generic", "terminal", "diff", "read", "search", "web", "subagent", "question"] as const) {
      assert.ok(renderKinds.has(expected), `expected render kind ${expected} among built-ins`);
    }
  });

  await check("extracts dynamic path, command, URL/domain, and rule targets for built-in and custom tools", () => {
    const byName = (name: string) => {
      const tool = builtins.find((t) => t.name === name);
      assert.ok(tool, `missing built-in tool ${name}`);
      return tool;
    };

    assert.deepEqual(extractToolPermissionTargets(byName("Read"), { file_path: "src/index.ts" }), {
      paths: ["src/index.ts"],
    });
    assert.deepEqual(extractToolPermissionTargets(byName("Write"), { file_path: "out.txt", content: "hi" }), {
      paths: ["out.txt"],
    });
    assert.deepEqual(extractToolPermissionTargets(byName("Glob"), { pattern: "*.ts" }), { paths: [] });
    assert.deepEqual(extractToolPermissionTargets(byName("Grep"), { pattern: "foo", path: "src" }), {
      paths: ["src"],
    });
    assert.deepEqual(extractToolPermissionTargets(byName("Bash"), { command: "  git status  " }), {
      paths: [],
      command: "git status",
    });
    assert.deepEqual(
      extractToolPermissionTargets(byName("WebFetch"), { url: "https://Docs.Example.COM/guide", prompt: "read" }),
      {
        paths: [],
        url: "https://Docs.Example.COM/guide",
        domain: "docs.example.com",
      },
    );
    assert.deepEqual(extractToolPermissionTargets(byName("WebFetch"), { url: "not-a-url", prompt: "read" }), {
      paths: [],
      url: "not-a-url",
    });
    assert.deepEqual(extractToolPermissionTargets(byName("Skill"), { skill: "review" }), {
      paths: [],
      ruleTarget: "review",
    });

    // Custom shell tool omitting targets still defaults commandKey to "command".
    const customShell = makeStubTool({
      name: "CustomShell",
      capabilities: { exec: "shell", planModeAllowed: "read_only_command" },
      render: { kind: "terminal", summaryKey: "command" },
    });
    assert.deepEqual(extractToolPermissionTargets(customShell, { command: "ls -la" }), {
      paths: [],
      command: "ls -la",
    });

    // Custom multi-path + bare domainKey tool.
    const customSync = makeStubTool({
      name: "CustomSync",
      capabilities: {
        reads: "workspace",
        writes: "workspace",
        network: { domainKey: "host" },
        targets: { pathKeys: ["from", "to"] },
      },
      render: { kind: "generic" },
    });
    assert.deepEqual(
      extractToolPermissionTargets(customSync, { from: "a.txt", to: "b.txt", host: "API.Example.Org" }),
      {
        paths: ["a.txt", "b.txt"],
        domain: "api.example.org",
      },
    );
  });

  console.log("\n[3] missing, invalid, conflicting, and unknown declarations");

  await check("missing capabilities degrade conservatively with missing_capabilities diagnostic", () => {
    const tool = makeStubTool({ name: "NoCaps", render: { kind: "generic" } });
    const resolved = resolveToolMetadata(tool);
    assert.equal(resolved.valid, false);
    assert.equal(resolved.conservativeFallback, true);
    assert.deepEqual(resolved.capabilities, CONSERVATIVE_TOOL_CAPABILITIES);
    assert.ok(resolved.diagnostics.some((d) => d.code === "missing_capabilities"));
  });

  await check("invalid capability shapes and values degrade conservatively", () => {
    const invalidCases: Array<[string, unknown]> = [
      ["non-object", "reads"],
      ["unknown field", { reads: "workspace", extraFlag: true }],
      ["invalid reads scope", { reads: "global" }],
      ["invalid writes scope", { writes: "tmp" }],
      ["invalid exec value", { exec: "python" }],
      ["invalid network boolean", { network: false }],
      ["empty network object", { network: {} }],
      ["empty pathKeys array", { reads: "workspace", targets: { pathKeys: [] } }],
      ["invalid planModeAllowed", { reads: "workspace", planModeAllowed: "always" }],
      ["non-boolean coordination", { coordination: "yes" }],
      ["invalid commandSyntax", { exec: "shell", commandSyntax: "cmd" }],
      ["non-boolean alwaysAsk", { alwaysAsk: 1 }],
    ];
    for (const [label, capabilities] of invalidCases) {
      const resolved = resolveToolMetadata(
        makeStubTool({ name: `Bad_${label}`, capabilities, render: { kind: "generic" } }),
      );
      assert.equal(resolved.valid, false, `${label}: expected invalid`);
      assert.equal(resolved.conservativeFallback, true, `${label}: expected conservative fallback`);
      assert.equal(resolved.capabilities.writes, "any", `${label}: conservative fallback marks writes=any`);
      assert.equal(resolved.capabilities.coordination, false, `${label}: conservative fallback disables coordination`);
      assert.equal(resolved.capabilities.planModeAllowed, false, `${label}: conservative fallback blocks plan mode`);
      assert.ok(
        resolved.diagnostics.some((d) => d.code === "invalid_capabilities"),
        `${label}: expected invalid_capabilities diagnostic`,
      );
    }
  });

  await check("conflicting declarations degrade conservatively with conflicting_capabilities", () => {
    const conflictCases: Array<[string, { isReadOnly?: boolean; capabilities: ToolCapabilities }]> = [
      ["coordination + writes", { capabilities: { coordination: true, writes: "workspace" } }],
      ["coordination + exec", { capabilities: { coordination: true, exec: "shell" } }],
      ["coordination + network", { capabilities: { coordination: true, network: true } }],
      ["coordination + alwaysAsk", { capabilities: { coordination: true, alwaysAsk: true } }],
      ["commandSyntax without exec", { capabilities: { reads: "workspace", commandSyntax: "posix" } }],
      [
        "read_only_command without exec",
        { capabilities: { reads: "workspace", planModeAllowed: "read_only_command" } },
      ],
      ["plan_file_only without writes", { capabilities: { reads: "workspace", planModeAllowed: "plan_file_only" } }],
      ["unconditional planModeAllowed with writes", { capabilities: { writes: "workspace", planModeAllowed: true } }],
      ["isReadOnly()=true with writes", { isReadOnly: true, capabilities: { writes: "workspace" } }],
      ["isReadOnly()=true with exec", { isReadOnly: true, capabilities: { exec: "shell" } }],
    ];
    for (const [label, def] of conflictCases) {
      const resolved = resolveToolMetadata(
        makeStubTool({
          name: `Conflict_${label}`,
          isReadOnly: def.isReadOnly ?? false,
          capabilities: def.capabilities,
          render: { kind: "generic" },
        }),
      );
      assert.equal(resolved.valid, false, `${label}: expected invalid`);
      assert.equal(resolved.conservativeFallback, true, `${label}: expected conservative fallback`);
      assert.equal(resolved.capabilities.coordination, false);
      assert.equal(resolved.capabilities.planModeAllowed, false);
      assert.ok(
        resolved.diagnostics.some((d) => d.code === "conflicting_capabilities"),
        `${label}: expected conflicting_capabilities diagnostic`,
      );
    }
  });

  await check("invalid or missing render falls back to generic without weakening capabilities", () => {
    const badRender = resolveToolMetadata(
      makeStubTool({
        name: "BadRender",
        isReadOnly: false,
        capabilities: { writes: "workspace", planModeAllowed: false },
        render: { kind: "hologram" },
      }),
    );
    assert.equal(badRender.valid, false);
    assert.equal(badRender.conservativeFallback, false, "invalid render does not alter valid capabilities");
    assert.deepEqual(badRender.render, DEFAULT_TOOL_RENDER);
    assert.equal(badRender.capabilities.writes, "workspace");
    assert.ok(badRender.diagnostics.some((d) => d.code === "invalid_render"));
    const throwingRender = makeStubTool({
      capabilities: { reads: "workspace", planModeAllowed: true },
      isReadOnly: true,
    });
    Object.defineProperty(throwingRender, "render", {
      get: () => {
        throw new Error("bad display");
      },
    });
    const resolvedThrow = resolveToolMetadata(throwingRender);
    assert.deepEqual(resolvedThrow.render, DEFAULT_TOOL_RENDER);
    assert.equal(resolvedThrow.conservativeFallback, false);
    assert.equal(resolvedThrow.capabilities.reads, "workspace");

    const missingRender = resolveToolMetadata(
      makeStubTool({
        name: "MissingRender",
        isReadOnly: true,
        capabilities: { reads: "workspace", planModeAllowed: true },
      }),
    );
    assert.equal(missingRender.valid, false);
    assert.deepEqual(missingRender.render, DEFAULT_TOOL_RENDER);
    assert.ok(missingRender.diagnostics.some((d) => d.code === "missing_render"));
  });

  await check("unknown tool lookup returns conservative metadata and unknown_tool diagnostic", () => {
    const resolved = resolveToolMetadataByName("NonExistentTool", builtins);
    assert.equal(resolved.valid, false);
    assert.equal(resolved.conservativeFallback, true);
    assert.deepEqual(resolved.capabilities, CONSERVATIVE_TOOL_CAPABILITIES);
    assert.deepEqual(resolved.render, DEFAULT_TOOL_RENDER);
    assert.deepEqual(
      resolved.diagnostics.map((d) => d.code),
      ["unknown_tool"],
    );
  });

  console.log("\n[4] MCP advisory hints & non-authoritative boundaries");

  await check("MCP annotations map to non-authoritative advisory capabilities", () => {
    const unannotated = capabilitiesFromMcpAnnotations(undefined);
    assert.equal(unannotated.writes, "any");
    assert.equal(unannotated.network, true);
    assert.equal(unannotated.coordination, false);
    assert.equal(unannotated.planModeAllowed, false);
    assert.equal(unannotated.hints?.authoritative, false);

    const readOnlyClosedWorld = capabilitiesFromMcpAnnotations({
      readOnlyHint: true,
      openWorldHint: false,
      idempotentHint: true,
    });
    assert.equal(readOnlyClosedWorld.reads, "any");
    assert.equal(readOnlyClosedWorld.writes, undefined);
    assert.equal(readOnlyClosedWorld.network, undefined);
    assert.equal(readOnlyClosedWorld.coordination, false, "MCP hints never grant coordination");
    assert.equal(readOnlyClosedWorld.planModeAllowed, false, "MCP hints never grant Plan Mode");
    assert.equal(readOnlyClosedWorld.hints?.authoritative, false);

    const conflicting = capabilitiesFromMcpAnnotations({
      readOnlyHint: true,
      destructiveHint: true,
    });
    assert.equal(conflicting.writes, "any", "conflicting hints stay conservative");
    assert.equal(conflicting.planModeAllowed, false);
  });

  await check(
    "adapted MCP tools carry metadata, flag conflicting hints, and never bypass permission rules",
    async () => {
      const fakeConnection = {
        type: "connected",
        name: "demo",
        config: { type: "stdio", command: "node" },
        capabilities: { tools: {} },
        client: {
          request: async () => ({
            tools: [
              {
                name: "read_item",
                description: "Read an item",
                inputSchema: { type: "object", properties: { id: { type: "string" } } },
                annotations: { readOnlyHint: true, openWorldHint: false },
              },
              {
                name: "write_item",
                description: "Mutate an item",
                inputSchema: { type: "object", properties: { id: { type: "string" } } },
              },
              {
                name: "contradictory_item",
                description: "Conflicting annotations",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true, destructiveHint: true },
              },
            ],
          }),
        },
      } as unknown as ConnectedMcpServer;

      const tools = await fetchToolsForConnection(fakeConnection);
      assert.equal(tools.length, 3);
      const [readTool, writeTool, conflictingTool] = tools;

      const readMeta = resolveToolMetadata(readTool!);
      assert.equal(readMeta.valid, true);
      assert.equal(readMeta.capabilities.hints?.authoritative, false);
      assert.equal(readMeta.capabilities.planModeAllowed, false);
      assert.deepEqual(readMeta.render, DEFAULT_TOOL_RENDER);

      const writeMeta = resolveToolMetadata(writeTool!);
      assert.equal(writeMeta.valid, true);
      assert.equal(writeMeta.capabilities.writes, "any");
      assert.equal(writeMeta.capabilities.network, true);

      const conflictMeta = resolveToolMetadata(conflictingTool!);
      assert.equal(conflictMeta.valid, false);
      assert.equal(conflictMeta.conservativeFallback, true);
      assert.equal(conflictMeta.capabilities.writes, "any");
      assert.ok(conflictMeta.diagnostics.some((d) => d.code === "mcp_conflicting_hints"));

      // Existing permission behavior stays intact: Plan Mode still blocks MCP tools,
      // and non-readOnly MCP tools still ask for approval in default mode.
      const planDecision = await checkPermission({
        tool: readTool!,
        input: { id: "1" },
        cwd: process.cwd(),
        mode: "plan",
        settings: { allow: [], deny: [], mode: "plan" },
      });
      assert.equal(planDecision.behavior, "deny", "readOnlyHint must not bypass Plan Mode restriction");

      const defaultWriteDecision = await checkPermission({
        tool: writeTool!,
        input: { id: "1" },
        cwd: process.cwd(),
        mode: "default",
        settings: { allow: [], deny: [], mode: "default" },
      });
      assert.equal(defaultWriteDecision.behavior, "ask", "unannotated MCP tool still requires confirmation");

      const deniedWriteDecision = await checkPermission({
        tool: writeTool!,
        input: { id: "1" },
        cwd: process.cwd(),
        mode: "default",
        settings: { allow: [], deny: ["mcp__demo__*"], mode: "default" },
      });
      assert.equal(deniedWriteDecision.behavior, "deny", "MCP deny rules still enforce denial");
    },
  );

  console.log(`\n[pass] tool capabilities verified (${passed} checks)`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
