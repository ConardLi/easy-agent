export async function* rows(chunks) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of chunks) text += decoder.decode(chunk);
  for (const line of text.trimEnd().split(/\r?\n/)) yield line.split(",");
}
