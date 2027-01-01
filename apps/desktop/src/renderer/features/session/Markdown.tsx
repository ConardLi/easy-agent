import { Check, Copy } from "lucide-react";
import "./prose.css";
import { Children, Fragment, isValidElement, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components, defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { HighlighterCore } from "shiki/core";
import { t } from "../../../shared/i18n";
import { mediaDestination } from "../../../shared/workspaceMedia";
import { WorkspaceMedia } from "./Media";
import { type MarkdownTree, stableEnd, TextPacer } from "./streaming";
import { useUi } from "../../state/ui";
import { cn, IconButton, Tooltip } from "../../design/primitives";

let highlighter: Promise<HighlighterCore> | null = null;

/** Load only the grammars and themes the conversation uses, with the JS regex engine (no wasm). */
function loadHighlighter(): Promise<HighlighterCore> {
  highlighter ??= Promise.all([import("shiki/core"), import("shiki/engine/javascript")]).then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) =>
    createHighlighterCore({
      engine: createJavaScriptRegexEngine(),
      themes: [import("shiki/dist/themes/vitesse-light.mjs"), import("shiki/dist/themes/vitesse-dark.mjs")],
      langs: [
        import("shiki/dist/langs/typescript.mjs"),
        import("shiki/dist/langs/tsx.mjs"),
        import("shiki/dist/langs/javascript.mjs"),
        import("shiki/dist/langs/json.mjs"),
        import("shiki/dist/langs/bash.mjs"),
        import("shiki/dist/langs/markdown.mjs"),
        import("shiki/dist/langs/css.mjs"),
        import("shiki/dist/langs/yaml.mjs"),
        import("shiki/dist/langs/diff.mjs"),
        import("shiki/dist/langs/python.mjs"),
      ],
    }),
  );
  return highlighter;
}

async function highlight(code: string, lang: string): Promise<string> {
  const h = await loadHighlighter();
  const alias: Record<string, string> = { ts: "typescript", js: "javascript", sh: "bash", shell: "bash", md: "markdown", yml: "yaml", py: "python" };
  const name = alias[lang] ?? lang;
  return h.codeToHtml(code, {
    lang: h.getLoadedLanguages().includes(name) ? name : "text",
    themes: { light: "vitesse-light", dark: "vitesse-dark" },
    defaultColor: false,
  });
}

const LANG_LABEL: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  json: "JSON",
  bash: "Shell",
  shell: "Shell",
  md: "Markdown",
  css: "CSS",
  yaml: "YAML",
  text: "Text",
  python: "Python",
};

export function CopyButton({ text, className, label = t("复制") }: { text: string; className?: string; label?: string }) {
  const [done, setDone] = useState(false);
  const toast = useUi((s) => s.toast);
  return (
    <Tooltip content={done ? t("已复制") : label}>
      <IconButton
        size="sm"
        className={className}
        aria-label={label}
        onClick={() => {
          void navigator.clipboard?.writeText(text).catch(() => {});
          setDone(true);
          toast(t("已复制到剪贴板"));
          setTimeout(() => setDone(false), 1400);
        }}
      >
        {done ? <Check className="text-success" /> : <Copy />}
      </IconButton>
    </Tooltip>
  );
}

export function CodeBlock({ code, lang, live }: { code: string; lang: string; live?: boolean }) {
  const [html, setHtml] = useState<string | null>(null);

  useEffect(() => {
    if (live) return;
    let alive = true;
    void highlight(code, lang).then((out) => alive && setHtml(out));
    return () => {
      alive = false;
    };
  }, [code, lang, live]);

  return (
    <div className="group/code overflow-hidden rounded-xl border border-line bg-surface">
      <div className="flex h-8 items-center justify-between border-b border-line pl-3.5 pr-1.5">
        <span className="text-[11.5px] font-medium text-fg-3">{LANG_LABEL[lang] ?? lang}</span>
        <CopyButton text={code} className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover/code:opacity-100" />
      </div>
      <div className="scroll-thin overflow-x-auto px-3.5 py-3">
        {html && !live ? (
          // biome-ignore lint/security/noDangerouslySetInnerHtml: shiki output of local text
          <div dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <pre className="shiki">
            <code>{code}</code>
          </pre>
        )}
      </div>
    </div>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

// Keep local media destinations for the IPC preview only. All other URLs
// still go through react-markdown's protocol checks.
function transform(url: string, key: string) {
  return (key === "href" || key === "src") && mediaDestination(url) ? url : defaultUrlTransform(url);
}

function components(live: boolean): Components {
  return {
    pre({ children }) {
      const child = Children.toArray(children)[0];
      const className = isValidElement<{ className?: string }>(child) ? (child.props.className ?? "") : "";
      const lang = /language-([\w-]+)/.exec(className)?.[1] ?? "text";
      return <CodeBlock code={textOf(children).replace(/\n$/, "")} lang={lang} live={live} />;
    },
    img({ src, alt }) {
      return <WorkspaceMedia source={typeof src === "string" ? src : ""} alt={alt || t("图片")} />;
    },
    a({ children, href, node }) {
      const media = href && mediaDestination(href);
      if (href && media) {
        // An image is already an interactive preview.
        if (node?.children.some((child) => child.type === "element" && child.tagName === "img")) return <>{children}</>;
        return <WorkspaceMedia source={href} alt={media.path.split("/").at(-1)!} link={children} />;
      }
      return (
        <a href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      );
    },
    table({ children }) {
      return (
        <div className="scroll-thin overflow-x-auto">
          <table>{children}</table>
        </div>
      );
    },
  };
}

const staticComponents = components(false);
const liveComponents = components(true);

const LiveBlock = memo(function LiveBlock({ text, freeze }: { text: string; freeze?: (end: number) => void }) {
  // Read offsets during the normal parse. Publish only the committed render's
  // boundary, so an interrupted React render cannot advance the cache.
  let end = 0;
  const inspect = () => (tree: MarkdownTree) => {
    end = stableEnd(text, tree);
  };
  useLayoutEffect(() => {
    if (end) freeze?.(end);
  });
  return (
    <ReactMarkdown remarkPlugins={freeze ? [remarkGfm, inspect] : [remarkGfm]} components={liveComponents} urlTransform={transform}>
      {text}
    </ReactMarkdown>
  );
});

interface Preview {
  text: string;
  offsets: number[];
}

/** Only the live row owns the clock. Its source in the session always holds
 * the entire received text, including during interruption and navigation. */
function StreamingMarkdown({ text }: { text: string }) {
  const [motion] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)"));
  const ref = useRef({
    target: "",
    visible: 0,
    pacer: new TextPacer(),
    frame: 0,
    offsets: [0],
  });
  const [preview, setPreview] = useState<Preview>({ text: "", offsets: [0] });

  useLayoutEffect(() => {
    const clock = ref.current;
    return () => {
      cancelAnimationFrame(clock.frame);
      clock.frame = 0;
    };
  }, []);

  useLayoutEffect(() => {
    const clock = ref.current;
    const replaced = !text.startsWith(clock.target);
    // Link/footnote definitions can change the meaning of earlier blocks.
    if (replaced || text.includes("]:")) clock.offsets = [0];
    // A remounted long reply should not play back from the beginning.
    const instant = replaced || motion.matches || (!clock.target && text.length > 384);
    clock.target = text;
    function paint() {
      const { target, visible, pacer, offsets } = clock;
      clock.visible = pacer.reveal(target, performance.now(), offsets.at(-1), instant || motion.matches);
      clock.frame = clock.visible < target.length ? requestAnimationFrame(paint) : 0;
      if (clock.visible !== visible || replaced) setPreview({ text: target.slice(0, clock.visible), offsets });
    }
    if (clock.frame && !instant) return;
    cancelAnimationFrame(clock.frame);
    paint();
  }, [motion, text]);

  const freeze = useCallback(
    (end: number) => {
      const clock = ref.current;
      if (!clock.target.includes("]:")) clock.offsets = [...preview.offsets, preview.offsets.at(-1)! + end];
    },
    [preview.offsets],
  );
  return (
    <>
      {preview.offsets.map((start, index) => {
        const next = preview.offsets[index + 1];
        return (
          <Fragment key={start}>
            {index > 0 && "\n"}
            <LiveBlock text={preview.text.slice(start, next)} freeze={next === undefined ? freeze : undefined} />
          </Fragment>
        );
      })}
    </>
  );
}

export const Markdown = memo(function Markdown({ text, streaming, className }: { text: string; streaming?: boolean; className?: string }) {
  return (
    <div className={cn("prose-agent", streaming && "stream-caret", className)}>
      {streaming ? (
        <StreamingMarkdown text={text} />
      ) : (
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={staticComponents} urlTransform={transform}>
          {text}
        </ReactMarkdown>
      )}
    </div>
  );
});
