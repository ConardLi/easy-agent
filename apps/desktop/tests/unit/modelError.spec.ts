import { expect, test } from "@playwright/test";
import { modelErrorSummary } from "../../src/renderer/features/session/modelError";
import { setLocale } from "../../src/shared/i18n";

test.afterEach(() => setLocale("zh-CN"));

test("a rejected reasoning history names the recovery options in the current locale", () => {
  const detail = 'API Error: 400 {"error":{"reason":"incompatible_thinking_history","message":"rejected","request_id":"example"}}';
  expect(modelErrorSummary(detail)).toEqual({ status: "400", message: "当前模型无法使用之前的推理记录。请切回原模型或新建会话。" });
  setLocale("en");
  expect(modelErrorSummary(detail).message).toContain("Switch back to the original model");
  expect(modelErrorSummary("API Error: signed or encrypted thinking belongs to another model or origin")).toEqual({
    message: modelErrorSummary(detail).message,
  });
});

test("short messages keep the useful part without an API prefix, response envelope or request ID", () => {
  expect(modelErrorSummary('API Error: 403 {"error":{"message":"Access denied. Request ID: example"}}')).toEqual({
    status: "403",
    message: "Access denied.",
  });
  expect(modelErrorSummary('API Error: HTTP 400 {"message":"Unknown parameter"}')).toEqual({ status: "400", message: "Unknown parameter" });
  expect(modelErrorSummary("API Error: Cannot read properties of undefined (reading 'length')").message).toBe("处理请求时缺少必要的数据。");
  expect(modelErrorSummary("API Error: A provider error").message).toBe("A provider error");
});

test("opaque responses and long strings never fill the conversation with diagnostic data", () => {
  for (const body of ['{"error":', '{"error":{"message":{}}}', "[]", "<html>bad request</html>"]) {
    expect(modelErrorSummary(`API Error: 400 ${body}`)).toEqual({ status: "400" });
  }
  expect(modelErrorSummary(`API Error: ${"😮".repeat(141)}`).message).toBe(`${"😮".repeat(140)}…`);
});
