/** Session permission boundaries, exercised only against a local scripted endpoint. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { AgentSession, PermissionInteraction, SessionEvent } from "../sdk/index.js";

const home = await mkdtemp(path.join(os.tmpdir(), "ea-permission-sessions-"));
const cwd = path.join(home, "workspace");
await mkdir(path.join(cwd, ".easy-agent"), { recursive: true });
for (const key of Object.keys(process.env)) if (/^(EASY_AGENT_|ANTHROPIC_)/.test(key)) delete process.env[key];
process.env.HOME = process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
const { createAnthropicFixture } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);
const { createAgentRuntime } = await import("../sdk/index.js");
const { getRegisteredTools } = await import("../tools/index.js");
const { checkPermission } = await import("../permissions/permissions.js");
const { SessionGrants } = await import("../permissions/sessionGrants.js");
const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const { withHarness } = await import("../harness/active.js");
const { resetSettingsCache } = await import("../config/sources.js");
const options = { cwd, services: false as const, logger: { warn() {}, error() {} } };
const policy = resolveHarnessFromInputs({
  workspaceTrusted: true,
  env: {},
  layers: [{ source: "policy", path: null, raw: { mode: "plan" } }],
});
const write = (file_path: string) => ({ kind: "tool" as const, name: "Write", input: { file_path, content: "ok\n" } });
const bash = (command: string) => ({ kind: "tool" as const, name: "Bash", input: { command } });
const done = { kind: "text" as const, text: "Done." };
const run = async (session: AgentSession, step: ReturnType<typeof write> | ReturnType<typeof bash>) => {
  fixture.script([step, done]);
  await session.send("Try the proposed operation.");
  assert.equal(fixture.remaining(), 0);
};

try {
  const projectSettings = path.join(cwd, ".easy-agent", "settings.json");
  await writeFile(projectSettings, JSON.stringify({ mode: "yolo" }));
  const untrusted = await createAgentRuntime(options);
  try {
    const session = await untrusted.createSession({ persist: false });
    assert.equal(session.getState().permissionMode, "default");
    assert.match(session.getState().permissionScope!.yoloBlockedReason!, /trusted workspace/i);
    assert.throws(() => session.setPermissionMode("yolo", { confirmYolo: true }), /trusted workspace/i);
    await session.close();
  } finally {
    await untrusted.dispose();
  }
  console.log("✓ project settings cannot enable YOLO and untrusted sessions refuse it");
  await writeFile(
    projectSettings,
    JSON.stringify({ deny: ["Bash(touch blocked*)", "WebFetch(domain:docs.python.org)", "Write(blocked.txt)"] }),
  );
  resetSettingsCache();
  const runtime = await createAgentRuntime({ ...options, trust: "session" });
  try {
    const grants = new SessionGrants(() => {});
    const decide = (name: string, input: Record<string, unknown>, directory = cwd, deny: string[] = []) =>
      checkPermission({
        cwd: directory,
        input,
        tool: getRegisteredTools().find((tool) => tool.name === name)!,
        settings: { allow: [], deny, mode: "default" },
        sessionRules: { allow: [], deny: [], grants },
      });
    const command = (command: string, dir?: string, deny?: string[]) => decide("Bash", { command }, dir, deny);
    const exact = await command("LC_ALL=C wc \\\n   -l input.txt");
    assert.equal(exact.behavior, "ask");
    assert.equal(exact.request.sessionGrant?.target, "LC_ALL=C wc -l input.txt");
    grants.remember(exact.request.sessionGrant!);
    for (const spelling of ["LC_ALL=C  wc -l input.txt", "LC_ALL=C wc \\\n  -l input.txt"]) {
      assert.equal((await command(spelling)).behavior, "allow");
      assert.equal((await command(spelling, home)).behavior, "ask");
      assert.equal((await command(spelling, cwd, ["Bash(wc *)"])).behavior, "deny");
    }
    for (const changed of ["LC_ALL=C wc -l other.txt", "LC_ALL=C wc -l Input.txt", "LANG=C wc -l input.txt"])
      assert.equal((await command(changed)).behavior, "ask");
    for (const complex of [
      "cd src && touch a",
      "touch a\ntouch b",
      "PATH=/other wc -l x",
      "echo $(date)",
      "touch *",
      "rm output",
      "cat a > b",
      "node file.js",
    ]) {
      assert.equal((await command(complex)).request.sessionGrant, undefined, complex);
    }
    const first = await decide("WebFetch", { url: "https://example.test/a" });
    grants.remember(first.request.sessionGrant!);
    assert.equal((await decide("WebFetch", { url: "https://example.test/b" })).behavior, "allow");
    for (const url of ["https://sub.example.test/a", "http://example.test/a", "https://example.test:8443/a"])
      assert.equal((await decide("WebFetch", { url })).behavior, "ask");
    assert.equal(
      (await decide("WebFetch", { url: "https://docs.python.org/" }, cwd, ["WebFetch(domain:docs.python.org)"]))
        .behavior,
      "deny",
    );
    console.log(
      "✓ exact commands round-trip across line continuations, with cwd, arguments and network origins isolated",
    );

    const privateDir = path.join(cwd, "private");
    await mkdir(privateDir);
    await symlink(privateDir, path.join(cwd, "alias"), "junction");
    const target = { file_path: path.join(privateDir, "result.txt"), content: "ok" };
    const proposal = await decide("Write", target);
    grants.remember(proposal.request.sessionGrant!);
    assert.equal((await decide("Write", { ...target, file_path: "private/result.txt" })).behavior, "allow");
    assert.equal((await decide("Write", { ...target, file_path: "private/other.txt" })).behavior, "ask");
    for (const rule of [
      "Write(private/result.txt)",
      "Write(private/**)",
      "Write(" + target.file_path + ")",
      "Write(private)",
    ]) {
      for (const file_path of [target.file_path, "private/../private/result.txt", "alias/result.txt"])
        assert.equal(
          (await decide("Write", { ...target, file_path }, cwd, [rule])).behavior,
          "deny",
          rule + " " + file_path,
        );
    }
    console.log("✓ file restrictions beat existing grants for relative, absolute, normalized and symlinked paths");

    await assert.rejects(runtime.createSession({ permissionMode: "yolo" }), /live session/);
    const requests: PermissionInteraction[] = [];
    const events: SessionEvent[] = [];
    let approve = true;
    const session = await runtime.createSession({
      handlers: {
        permission(request) {
          requests.push(request);
          return { decision: approve ? "allow_always" : "deny" };
        },
      },
    });
    session.subscribe((event) => events.push(event));
    const second = await runtime.createSession({ persist: false, interactions: [] });
    assert.equal(session.getState().permissionMode, "default");
    assert.throws(() => session.setPermissionMode("yolo"), /confirmYolo/);
    assert.equal(session.getState().permissionScope?.workspace, cwd);
    assert.ok(session.getState().permissionScope?.fileRoots.includes(cwd));
    await run(session, bash("touch narrow.txt"));
    await run(session, bash("touch  narrow.txt"));
    assert.equal(requests.length, 1);
    const grant = session.getState().permissionGrants![0]!;
    assert.equal(grant.target, "touch narrow.txt");
    assert.deepEqual(second.getState().permissionGrants, []);
    session.setPermissionMode("auto");
    await run(session, bash("touch narrow.txt"));
    assert.equal(requests.length, 1, "an approved command needs no classifier");
    session.revokePermissionGrant(grant.id);
    assert.throws(() => session.revokePermissionGrant(grant.id), /no longer active/);
    fixture.script([bash("touch narrow.txt"), { kind: "error", status: 400, message: "no forced tools" }, done]);
    await session.send("Review the command.");
    assert.equal(requests.length, 2);
    assert.equal(requests.at(-1)?.autoReview?.status, "paused");
    await run(session, bash("touch narrow.txt"));
    assert.equal(requests.length, 2, "a grant remains usable while review is unavailable");
    approve = false;
    await run(session, bash("touch different.txt"));
    assert.equal(requests.length, 3);
    await assert.rejects(readFile(path.join(cwd, "different.txt")), { code: "ENOENT" });
    assert.equal(events.filter((event) => event.type === "permission_grants_changed").length, 3);
    console.log("✓ approval, revocation, refusal and paused Auto use live SDK permission decisions");

    await session.setPermissionMode("yolo", { confirmYolo: true });
    assert.equal(second.getState().permissionMode, "default");
    const before = requests.length;
    for (const file of ["first.txt", "second.txt"]) {
      await run(session, write(file));
      assert.equal(await readFile(path.join(cwd, file), "utf8"), "ok\n");
    }
    await run(session, bash("pwd && touch blocked.txt"));
    await run(session, write(path.join(cwd, "blocked.txt")));
    await assert.rejects(readFile(path.join(cwd, "blocked.txt")), { code: "ENOENT" });
    assert.equal(requests.length, before, "routine approvals and hard denials never ask");
    session.setPermissionMode("default");
    await run(session, write("after.txt"));
    assert.equal(requests.length, before + 1);
    await assert.rejects(readFile(path.join(cwd, "after.txt")), { code: "ENOENT" });
    await session.setPermissionMode("yolo", { confirmYolo: true });
    const id = session.id;
    await session.close();
    const restored = await runtime.resumeSession(id);
    assert.equal(restored.getState().permissionMode, "default");
    assert.deepEqual(restored.getState().permissionGrants, []);
    await restored.close();
    const replacement: SessionEvent[] = [];
    second.subscribe((event) => replacement.push(event));
    await second.setPermissionMode("yolo", { confirmYolo: true });
    await second.send("/resume " + id);
    const replaced = replacement.findIndex((event) => event.type === "session_replaced");
    assert.ok(replaced >= 0);
    const snapshot = replacement[replaced + 1];
    assert.ok(snapshot?.type === "state_snapshot");
    assert.equal(snapshot.state.permissionMode, "default");
    assert.deepEqual(snapshot.state.permissionGrants, []);
    await second.close();
    console.log(
      "✓ YOLO skips routine approvals, retains denials, exits cleanly and never carries over to a resumed session",
    );

    const changed = await runtime.createSession({ persist: false, interactions: [] });
    const original = await readFile(projectSettings, "utf8");
    const revision = changed.getState().permissionScope!.revision;
    await writeFile(
      projectSettings,
      JSON.stringify({
        ...JSON.parse(original),
        sandbox: { enabled: true, excludedCommands: ["touch"], network: { allowedDomains: ["only.test"] } },
      }),
    );
    await assert.rejects(
      async () => changed.setPermissionMode("yolo", { confirmYolo: true, scopeRevision: revision }),
      /scope changed/i,
    );
    assert.equal(changed.getState().permissionMode, "default");
    const narrow = changed.getState().permissionScope!;
    assert.deepEqual(narrow.allowedDomains, ["only.test"]);
    await assert.rejects(
      async () => changed.setPermissionMode("yolo", { confirmYolo: true, scopeRevision: revision }),
      /scope changed/i,
    );
    await changed.setPermissionMode("yolo", { confirmYolo: true, scopeRevision: narrow.revision });
    await run(changed, bash("touch excluded.txt"));
    await assert.rejects(readFile(path.join(cwd, "excluded.txt")), { code: "ENOENT" });
    await writeFile(projectSettings, original);
    await run(changed, write("scope-changed.txt"));
    assert.equal(changed.getState().permissionMode, "default");
    await assert.rejects(readFile(path.join(cwd, "scope-changed.txt")), { code: "ENOENT" });
    await changed.close();
    console.log("✓ changed on-disk scope blocks stale confirmations, sandbox exclusions and unattended execution");
    await withHarness(policy, async () => {
      const managed = await runtime.createSession({ permissionMode: "auto", persist: false });
      assert.equal(managed.getState().permissionMode, "plan");
      assert.match(managed.getState().permissionScope?.yoloBlockedReason ?? "", /policy/i);
      assert.throws(() => managed.setPermissionMode("yolo", { confirmYolo: true }), /policy/i);
      await managed.close();
    });
    console.log("✓ managed mode wins at creation and during the session");
  } finally {
    await runtime.dispose();
  }
} finally {
  await fixture.close();
  await rm(home, { recursive: true, force: true });
}
