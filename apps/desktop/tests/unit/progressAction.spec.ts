import { expect, test } from "@playwright/test";
import { progressAction } from "../../src/renderer/features/composer/progressAction";

test("progress uses file paths and task subjects without leaking file contents or generic input fields", () => {
  const view: Parameters<typeof progressAction>[0] = {
    cwd: "C:\\project",
    pendingRequests: [],
    tasks: [{ id: "1", subject: "检查动画", description: "details", status: "in_progress", blocks: [], blockedBy: [] }],
    tools: {
      read: { name: "Read", inputJson: '{"file_path":"C:/project/outputs/test.svg"' },
      write: { name: "Write", input: { file_path: "outputs/test.svg", content: "private" } },
      update: { name: "TaskUpdate", input: { taskId: "1" } },
      command: { name: "Bash", input: { command: "npm   run\n  build" } },
      unknown: { name: "External", input: { token: "secret" } },
      custom: { name: "Analyse", render: { kind: "generic", summaryKey: "label" }, input: { label: "scene", token: "secret" } },
    },
  };
  const action = (id: string) => progressAction(view, { id, name: view.tools[id]!.name });
  expect(action("read")).toBe("读取文件 outputs/test.svg");
  expect(action("write")).toBe("写入文件 outputs/test.svg");
  expect(action("update")).toBe("更新任务 检查动画");
  expect(action("command")).toBe("运行命令 npm run build");
  expect(action("unknown")).toBe("External");
  expect(action("custom")).toBe("Analyse scene");
});
