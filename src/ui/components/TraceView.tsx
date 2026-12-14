/**
 * Full-screen `/trace` view: the current session's requests and decisions,
 * oldest first, and the details of one record. Rendered in place of the live
 * frame, like the transcript overlay; useTraceView owns its keys and data.
 */
import type React from "react";
import { Box, Text } from "ink";
import { traceRowLine } from "../../trace/traceFormat.js";
import type { TraceViewState } from "../hooks/useTraceView.js";
import { theme } from "../theme.js";

interface TraceViewProps {
  state: TraceViewState;
  /** Rows between the header and the footer. */
  viewportHeight: number;
  rows: number;
  columns: number;
}

const clip = (line: string, width: number) =>
  line.length > width ? `${line.slice(0, Math.max(0, width - 1))}…` : line;

export function TraceView({ state, viewportHeight, rows, columns }: TraceViewProps): React.ReactNode {
  const width = Math.max(20, columns - 2);
  const { detail } = state;
  const header = [
    state.sessionId ? `session ${state.sessionId.slice(0, 8)}` : "no session",
    state.level ? `trace.level ${state.level}` : undefined,
    `${state.rows.length}${state.hasMore ? "+" : ""} records`,
    state.loading ? "reading…" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  let body: React.ReactNode;
  let status: string;
  let footer: string;
  if (detail) {
    const window = detail.lines.slice(detail.scroll, detail.scroll + viewportHeight);
    body = detail.loading ? (
      <Text color={theme.muted}>Reading…</Text>
    ) : detail.error ? (
      <Text color={theme.error}>{detail.error}</Text>
    ) : (
      <Text>{window.map((line) => clip(line, width)).join("\n")}</Text>
    );
    const end = Math.min(detail.scroll + viewportHeight, detail.lines.length);
    status =
      detail.lines.length > 0 ? `${detail.title}  ${detail.scroll + 1}–${end} / ${detail.lines.length}` : detail.title;
    footer = "↑/↓ scroll · PgUp/PgDn page · g/G top/bottom · Esc / ← back";
  } else {
    const visible = state.rows.slice(state.top, state.top + viewportHeight);
    if (state.error) {
      body = <Text color={theme.error}>{`Could not read the records: ${state.error}`}</Text>;
    } else if (state.rows.length === 0) {
      body = <Text color={theme.muted}>{state.loading ? "Reading…" : "No records in this session yet."}</Text>;
    } else {
      body = (
        <Box flexDirection="column">
          {visible.map((row, offset) => {
            const index = state.top + offset;
            const line = clip(traceRowLine(row, state.depths[index] ?? 0), width - 2);
            return index === state.index ? (
              <Text key={row.cursor} backgroundColor={theme.userBarBg} color={theme.brandLight}>
                {`› ${line}`}
              </Text>
            ) : (
              <Text key={row.cursor} color={row.kind === "decision" ? undefined : theme.muted}>
                {`  ${line}`}
              </Text>
            );
          })}
        </Box>
      );
    }
    const selected = state.rows[state.index];
    status = [selected?.notes.join("; "), ...state.notes].filter(Boolean).join("  ") || " ";
    footer = "↑/↓ select · PgUp/PgDn page · g/G first/last · Enter details · r reload · Esc / q close";
  }

  return (
    <Box flexDirection="column" height={rows}>
      <Box>
        <Text backgroundColor={theme.userBarBg} color={theme.brandLight}>
          {" Trace "}
        </Text>
        <Text color={theme.muted}>{`  ${header}  (not sent to the model)`}</Text>
      </Box>
      <Box flexDirection="column" height={viewportHeight}>
        {body}
      </Box>
      <Text color={theme.muted}>{clip(status, width)}</Text>
      <Text color={theme.muted} dimColor>
        {clip(footer, width)}
      </Text>
    </Box>
  );
}
