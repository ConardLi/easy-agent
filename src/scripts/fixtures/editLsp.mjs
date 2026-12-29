// Minimal stdio server for edit feedback. Each word starting with ERR is an error.
const pull = process.argv.includes("--pull");
let input = Buffer.alloc(0);
const reports = new Map();
const documents = new Map();

function send(message) {
  const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`);
  process.stdout.write(payload);
}

function receive({ method, id, params }) {
  if (method === "initialize") {
    send({ id, result: { capabilities: { textDocumentSync: 1, ...(pull ? { diagnosticProvider: {} } : {}) } } });
  } else if (method === "textDocument/didOpen" || method === "textDocument/didChange") {
    const { uri, version } = params.textDocument;
    const text = params.textDocument.text ?? params.contentChanges[0].text;
    documents.set(uri, text);
    if (text.includes("HANG")) return;
    const diagnostics = text.split(/\r?\n/).flatMap((line, index) =>
      Array.from(line.matchAll(/(?:ERR|WARN)\w+/g), ([message]) => ({
        severity: message.startsWith("ERR") ? 1 : 2,
        message,
        code: 100,
        source: "fixture",
        range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },
      })),
    );
    reports.set(uri, diagnostics);
    if (pull) return;
    const publish = (params) => send({ method: "textDocument/publishDiagnostics", params });
    const wrong = [{ ...diagnostics[0], severity: 1, message: "ERRstale" }];
    publish({ uri: uri + ".other", version, diagnostics: wrong });
    publish({ uri, version: version - 1, diagnostics: wrong });
    publish({ uri, version, diagnostics });
  } else if (method === "textDocument/diagnostic") {
    if (documents.get(params.textDocument.uri) === "HANG") return;
    send({ id, result: { kind: "full", items: reports.get(params.textDocument.uri) } });
  } else if (method === "fixture/latest") {
    send({ id, result: documents.get(params.uri) });
  } else if (id !== undefined) send({ id, result: null });
}

process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const header = input.indexOf("\r\n\r\n");
    if (header < 0) return;
    const end = header + 4 + Number(/Content-Length: (\d+)/i.exec(input.toString("ascii", 0, header))[1]);
    if (input.length < end) return;
    receive(JSON.parse(input.toString("utf8", header + 4, end)));
    input = input.subarray(end);
  }
});
