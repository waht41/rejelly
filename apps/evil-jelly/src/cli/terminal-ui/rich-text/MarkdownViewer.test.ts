import { renderToString, Static } from "ink";
import { createElement } from "react";
import stripAnsi from "strip-ansi";
import { describe, expect, it } from "vitest";
import {
  MarkdownViewer,
  markdownHeadingStyle,
  markdownTableLayout,
  markdownTableRowHeight,
  StreamMarkdownViewer,
  splitStreamingMarkdown,
  terminalCellWidth,
} from "./MarkdownViewer";
import { parseMarkdownBlocks } from "./markdownParser";
import { warmSyntaxHighlighter } from "./syntaxHighlight";

function renderedInlineText(markdown: string): string {
  const [block] = parseMarkdownBlocks(markdown);
  if (block?.type === "heading" || block?.type === "paragraph") {
    return block.text;
  }
  throw new Error(`Expected one heading or paragraph, got ${block?.type ?? "nothing"}`);
}

describe("parseMarkdownBlocks", () => {
  it("groups prose, headings, lists, quotes, and code fences", () => {
    const blocks = parseMarkdownBlocks(
      [
        "# Title",
        "",
        "First paragraph",
        "continues here.",
        "",
        "- one",
        "- two",
        "",
        "> quoted",
        "> text",
        "",
        "```ts",
        "const value = 1;",
        "```",
      ].join("\n"),
    );

    expect(blocks).toMatchObject([
      { type: "heading", depth: 1, text: "Title" },
      { type: "paragraph", text: "First paragraph continues here." },
      {
        type: "list",
        ordered: false,
        items: [
          { depth: 0, marker: null, text: "one" },
          { depth: 0, marker: null, text: "two" },
        ],
      },
      { type: "quote", lines: [{ text: "quoted" }, { text: "text" }] },
      { type: "code", language: "ts", lines: ["const value = 1;"] },
    ]);
  });

  it("keeps ordered lists separate from unordered lists", () => {
    expect(parseMarkdownBlocks("1. first\n2. second\n- third")).toMatchObject([
      {
        type: "list",
        ordered: true,
        items: [
          { depth: 0, marker: 1, text: "first" },
          { depth: 0, marker: 2, text: "second" },
        ],
      },
      { type: "list", ordered: false, items: [{ depth: 0, marker: null, text: "third" }] },
    ]);
  });

  it("keeps one loose list together instead of restarting it at every blank line", () => {
    const [block] = parseMarkdownBlocks("1. first\n\n2. second\n\n3. third");

    expect(block).toMatchObject({
      type: "list",
      ordered: true,
      items: [
        { depth: 0, marker: 1, text: "first" },
        { depth: 0, marker: 2, text: "second" },
        { depth: 0, marker: 3, text: "third" },
      ],
    });
  });

  it("ends a loose list at content that is not another item", () => {
    expect(parseMarkdownBlocks("- first\n\nProse after the list.")).toMatchObject([
      { type: "list", ordered: false, items: [{ depth: 0, marker: null, text: "first" }] },
      { type: "paragraph", text: "Prose after the list." },
    ]);
  });

  it("numbers each nesting level on its own and resumes the outer count", () => {
    const [block] = parseMarkdownBlocks(
      ["1. outer", "    1. inner", "    2. inner", "2. outer", "    - bullet"].join("\n"),
    );

    expect(block).toMatchObject({
      type: "list",
      ordered: true,
      items: [
        { depth: 0, marker: 1, text: "outer" },
        { depth: 1, marker: 1, text: "inner" },
        { depth: 1, marker: 2, text: "inner" },
        { depth: 0, marker: 2, text: "outer" },
        { depth: 1, marker: null, text: "bullet" },
      ],
    });
  });

  it("starts a list from its own first marker", () => {
    const [block] = parseMarkdownBlocks("5. fifth\n6. sixth");

    expect(block).toMatchObject({
      type: "list",
      ordered: true,
      items: [
        { depth: 0, marker: 5, text: "fifth" },
        { depth: 0, marker: 6, text: "sixth" },
      ],
    });
  });

  it("keeps fenced code blocks inside list items", () => {
    const [block] = parseMarkdownBlocks(
      ["2. Includes:", "", "   ```text", "   first", "   second", "   ```"].join("\n"),
    );

    expect(block).toMatchObject({
      type: "list",
      ordered: true,
      items: [
        {
          depth: 0,
          marker: 2,
          text: "Includes:",
        },
        { type: "code", language: "text", lines: ["first", "second"] },
      ],
    });
  });

  it("parses GFM tables with alignment markers", () => {
    expect(
      parseMarkdownBlocks(
        [
          "| Name | Count | Status |",
          "| :--- | ---: | :---: |",
          "| alpha | 12 | ok |",
          "| beta | 3 | pending |",
        ].join("\n"),
      ),
    ).toMatchObject([
      {
        type: "table",
        headers: ["Name", "Count", "Status"],
        alignments: ["left", "right", "center"],
        rows: [
          ["alpha", "12", "ok"],
          ["beta", "3", "pending"],
        ],
      },
    ]);
  });

  it("keeps an escaped pipe inside a table code span", () => {
    expect(
      parseMarkdownBlocks(["| a | b |", "| --- | --- |", "| `x\\|y` | z |"].join("\n")),
    ).toMatchObject([
      {
        type: "table",
        headers: ["a", "b"],
        alignments: ["left", "left"],
        rows: [["x|y", "z"]],
      },
    ]);
  });

  it("keeps pipe text without a separator row as prose", () => {
    expect(parseMarkdownBlocks("Use foo | bar as plain text.")).toMatchObject([
      { type: "paragraph", text: "Use foo | bar as plain text." },
    ]);
  });

  it("consumes incomplete streaming block starts as prose", () => {
    expect(parseMarkdownBlocks("## ")).toMatchObject([{ type: "paragraph", text: "##" }]);
    expect(parseMarkdownBlocks("- ")).toMatchObject([{ type: "paragraph", text: "-" }]);
    expect(parseMarkdownBlocks("1. ")).toMatchObject([{ type: "paragraph", text: "1." }]);
  });

  it("supports CommonMark and GFM structures through mdast", () => {
    expect(
      parseMarkdownBlocks(
        [
          "Setext title",
          "============",
          "",
          "- [x] done",
          "- [ ] todo",
          "",
          "~~~js",
          "x()",
          "~~~",
        ].join("\n"),
      ),
    ).toMatchObject([
      { type: "heading", depth: 1, text: "Setext title" },
      {
        type: "list",
        ordered: false,
        items: [
          { depth: 0, marker: null, text: "[x] done" },
          { depth: 0, marker: null, text: "[ ] todo" },
        ],
      },
      { type: "code", language: "js", lines: ["x()"] },
    ]);
  });
});

describe("MarkdownViewer headings", () => {
  it("gives each level its own marker so a numbered heading is not read as a list item", () => {
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: ["# Alpha", "## Beta", "### 2. Gamma", "#### Delta", "1. item"].join("\n"),
        columns: 40,
      }),
      { columns: 40 },
    );

    expect(stripAnsi(output).split("\n")).toEqual([
      "Alpha",
      // The rule underlines the title, not the viewport.
      "━━━━━",
      "",
      "▌ Beta",
      "",
      "● 2. Gamma",
      "",
      "· Delta",
      "",
      "1. item",
    ]);
  });

  it("dims and cools the colour ramp as the level deepens", () => {
    expect(markdownHeadingStyle(1)).toMatchObject({ color: "cyanBright", bold: true, rule: true });
    expect(markdownHeadingStyle(2)).toMatchObject({ color: "cyanBright", bold: true, rule: false });
    expect(markdownHeadingStyle(3)).toMatchObject({ color: "cyan", bold: true });
    expect(markdownHeadingStyle(4)).toMatchObject({ color: "blue", bold: false, dim: false });
    // Every level past the table shares the deepest style instead of falling off it.
    expect(markdownHeadingStyle(6)).toEqual(markdownHeadingStyle(5));
    expect(markdownHeadingStyle(6)).toMatchObject({ dim: true });
  });
});

describe("MarkdownViewer lists", () => {
  it("numbers a blank-line separated list in sequence and indents its nesting", () => {
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: ["1. first", "", "2. second", "    1. nested", "", "3. third"].join("\n"),
        columns: 40,
      }),
      { columns: 40 },
    );

    expect(stripAnsi(output).split("\n")).toEqual([
      "1. first",
      "2. second",
      "  1. nested",
      "3. third",
    ]);
  });

  it("keeps nested indentation when flushed through Ink Static", () => {
    const text = [
      "**有序列表：**",
      "",
      "1. 第一步：打开终端",
      "2. 第二步：输入命令",
      "3. 第三步：查看输出",
      "   1. 子步骤 A",
      "   2. 子步骤 B",
      "4. 第四步：完成",
    ].join("\n");
    const output = renderToString(
      createElement(Static, {
        items: [text],
        children: (item: unknown) =>
          createElement(MarkdownViewer, { key: "list", text: String(item), columns: 80 }),
      }),
      { columns: 80 },
    );

    expect(stripAnsi(output).split("\n")).toContain("  1. 子步骤 A");
    expect(stripAnsi(output).split("\n")).toContain("  2. 子步骤 B");
  });
});

describe("inline emphasis from the block AST", () => {
  it("renders CJK punctuation boundaries in both live and completed messages", () => {
    const statement = "探针发起TCP连接后，5秒内没有得到“建连完成”的结果，于是本机截止计时结束。";
    const text = `目前能确认的是：**${statement}**日志中的 \`i/o timeout\` 本身没有说明哪台设备出了问题。`;

    expect(parseMarkdownBlocks(text)).toMatchObject([
      {
        type: "paragraph",
        nodes: [
          { type: "text", value: "目前能确认的是：" },
          { type: "strong", children: [{ type: "text", value: statement }] },
          { type: "text", value: "日志中的 " },
          { type: "inlineCode", value: "i/o timeout" },
          { type: "text", value: " 本身没有说明哪台设备出了问题。" },
        ],
      },
    ]);
    for (const viewer of [MarkdownViewer, StreamMarkdownViewer]) {
      const output = renderToString(createElement(viewer, { text, columns: 240 }), {
        columns: 240,
      });
      expect(stripAnsi(output)).toBe(
        `目前能确认的是：${statement}日志中的 i/o timeout 本身没有说明哪台设备出了问题。`,
      );
    }
  });

  it("preserves nested CJK emphasis through headings, lists, quotes, and table cells", () => {
    const inline = "前文**“粗体 *斜体*”**后文";
    const text = [
      `# ${inline}`,
      "",
      `- ${inline}`,
      "",
      `> ${inline}`,
      "",
      "| 内容 |",
      "| --- |",
      `| ${inline} |`,
    ].join("\n");
    const output = stripAnsi(
      renderToString(createElement(MarkdownViewer, { text, columns: 80 }), { columns: 80 }),
    );

    expect(output.match(/前文“粗体 斜体”后文/g)).toHaveLength(4);
    expect(output).not.toContain("*");
  });

  it("leaves code, escaped markers, and non-CJK delimiter rules intact", () => {
    const text = [
      "`**结束。**正文` 与 \\*\\*结束。\\*\\*正文",
      "",
      "```text",
      "**结束。**正文",
      "```",
      "",
      "foo_bar_baz and **done.**next and **outer *inner*** and ~~removed~~",
    ].join("\n");

    expect(parseMarkdownBlocks(text)).toMatchObject([
      {
        type: "paragraph",
        nodes: [
          { type: "inlineCode", value: "**结束。**正文" },
          { type: "text", value: " 与 **结束。**正文" },
        ],
      },
      { type: "code", language: "text", lines: ["**结束。**正文"] },
      {
        type: "paragraph",
        text: "foo_bar_baz and **done.**next and outer inner and removed",
        nodes: [
          { type: "text", value: "foo_bar_baz and **done.**next and " },
          {
            type: "strong",
            children: [{ type: "text", value: "outer " }, { type: "emphasis" }],
          },
          { type: "text", value: " and " },
          { type: "delete", children: [{ type: "text", value: "removed" }] },
        ],
      },
    ]);
  });

  it("preserves single-tilde ranges alongside explicit strikethrough", () => {
    const ranges = "16~32 个 Actor 进程各带 50~60 个 C# 宿主进程";
    const text = `${ranges}，~~旧配置~~`;
    const output = renderToString(createElement(MarkdownViewer, { text, columns: 100 }), {
      columns: 100,
    });

    expect(stripAnsi(output)).toBe(`${ranges}，旧配置`);
  });

  it("renders leading emphasis without reparsing block text", () => {
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: [
          "# **`PASTE_COALESCE_MS = 30`** — threshold",
          "",
          "**[Image #N]** — attachment",
          "",
          '- _emph_ and __strong__, **"quoted"**, **(parenthesized)**',
        ].join("\n"),
        columns: 100,
      }),
      { columns: 100 },
    );
    const visible = stripAnsi(output);

    expect(visible).toContain("PASTE_COALESCE_MS = 30 — threshold");
    expect(visible).toContain("[Image #N] — attachment");
    expect(visible).toContain('emph and strong, "quoted", (parenthesized)');
    expect(visible).not.toContain("**");
    expect(visible).not.toContain("__");
    expect(visible).not.toContain("_emph_");
  });

  it("keeps inline nodes and blank lines inside quotes", () => {
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: ["> **first", "> line**", ">", ">> nested"].join("\n"),
        columns: 80,
      }),
      { columns: 80 },
    );

    expect(stripAnsi(output).split("\n")).toEqual([" │ first", " │ line", " │", " │ │ nested"]);
  });

  it("keeps a loose list item's quote between its introduction and follow-up", () => {
    const text = [
      "- **A 组**：与当前决策无关。",
      "- **B 组**：其中明确提到：",
      "  > 实验本身也消耗**有限的预算**。",
      "  补充说明。",
      "随后，两组都进行了相同的讨论。",
    ].join("\n\n");

    for (const viewer of [MarkdownViewer, StreamMarkdownViewer]) {
      const output = renderToString(createElement(viewer, { text, columns: 100 }), {
        columns: 100,
      });
      expect(stripAnsi(output).split("\n").filter(Boolean)).toEqual([
        "- A 组：与当前决策无关。",
        "- B 组：其中明确提到：",
        "  │ 实验本身也消耗有限的预算。",
        "  补充说明。",
        "随后，两组都进行了相同的讨论。",
      ]);
    }
  });

  it("accounts for nested quote gutters while wrapping", () => {
    const columns = 18;
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: "> > nested quote content wraps across rows",
        columns,
      }),
      { columns },
    );
    const visibleLines = stripAnsi(output).split("\n");

    expect(visibleLines.length).toBeGreaterThan(1);
    for (const line of visibleLines) {
      expect(line).toMatch(/^ │ │ /);
      expect(terminalCellWidth(line)).toBeLessThanOrEqual(columns);
    }
  });
});

describe("MarkdownViewer code blocks", () => {
  it("renders fenced code nested under an ordered list item", () => {
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: ["2. Includes:", "", "   ```text", "   first", "   second", "   ```"].join("\n"),
        columns: 80,
      }),
      { columns: 80 },
    );

    expect(output).toBe("2. Includes:\n\n   first\n   second");
  });

  it("renders plainly before warmup, then highlights known languages", async () => {
    const code = ["interface User {", "  active: boolean;", '  name: "Alice";', "}"];
    const text = ["```typescript", ...code, "```"].join("\n");
    const plainOutput = renderToString(createElement(MarkdownViewer, { text, columns: 80 }), {
      columns: 80,
    });

    expect(plainOutput).toBe(code.join("\n"));
    await warmSyntaxHighlighter();
    const output = renderToString(
      createElement(MarkdownViewer, {
        text,
        columns: 80,
      }),
      { columns: 80 },
    );

    expect(stripAnsi(output)).toBe(code.join("\n"));
    expect(output).toContain("\u001B[38;2;203;166;247minterface\u001B[39m");
    expect(output).toContain("\u001B[38;2;249;226;175mactive\u001B[39m");
    expect(output).toContain("\u001B[38;2;243;139;168mboolean\u001B[39m");
    expect(output).toContain('\u001B[38;2;166;227;161m"Alice"\u001B[39m');
    expect(output).not.toContain("typescript");
    expect(stripAnsi(output)).not.toContain("┌");
  });

  it("falls back to plain text for an unknown or omitted language", () => {
    const code = "const value = 1;";
    const unknown = renderToString(
      createElement(MarkdownViewer, {
        text: `\`\`\`unknown-language\n${code}\n\`\`\``,
        columns: 80,
      }),
      { columns: 80 },
    );
    const omitted = renderToString(
      createElement(MarkdownViewer, { text: `\`\`\`\n${code}\n\`\`\``, columns: 80 }),
      { columns: 80 },
    );

    expect(unknown).toBe(code);
    expect(omitted).toBe(code);
  });

  it("uses the shared semantic palette for diff fences", () => {
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: "```diff\n@@ -1 +1 @@\n-old\n+new\n```",
        columns: 80,
      }),
      { columns: 80 },
    );

    expect(output).toContain("\u001B[38;2;137;220;235m@@ -1 +1 @@\u001B[39m");
    expect(output).toContain("\u001B[38;2;243;139;168m-old\u001B[39m");
    expect(output).toContain("\u001B[38;2;166;227;161m+new\u001B[39m");
  });

  it("hard-wraps long code lines without truncating their content", () => {
    const url = "https://example.com/a/very/long/path?first=alpha&second=omega";
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: ["```text", url, "```"].join("\n"),
        columns: 24,
      }),
      { columns: 24 },
    );

    const visibleOutput = stripAnsi(output);
    const renderedContent = visibleOutput.split("\n").join("");
    const hyperlinkOpen = `\u001B]8;;${url}\u0007`;

    expect(renderedContent).toBe(url);
    expect(output).not.toContain("…");
    expect(output.split(hyperlinkOpen).length - 1).toBeGreaterThan(1);
  });
});

describe("terminal hyperlinks", () => {
  const render = (text: string, columns: number) =>
    renderToString(createElement(MarkdownViewer, { text, columns }), { columns });

  it("keeps sentence punctuation and wrapping brackets out of the link target", () => {
    const output = render("See (https://example.com/docs), then https://example.com/next.", 80);

    expect(output).toContain("]8;;https://example.com/docs");
    expect(output).toContain("]8;;https://example.com/next");
    expect(output).not.toContain("https://example.com/docs)");
    expect(output).not.toContain("https://example.com/next.");
    expect(stripAnsi(output)).toContain("See (https://example.com/docs), then");
  });

  it("keeps a balanced bracket pair that belongs to the url", () => {
    const output = render("https://example.com/a_(b) tail", 80);

    expect(output).toContain("]8;;https://example.com/a_(b)");
  });

  it("links urls in prose, inline code, and quotes", () => {
    const url = "https://example.com/x";
    const open = `]8;;${url}`;

    expect(render(`prose ${url} here`, 80)).toContain(open);
    expect(render(`prose \`${url}\` here`, 80)).toContain(open);
    expect(render(`> quoted ${url}`, 80)).toContain(open);
  });
});

describe("MarkdownViewer tables", () => {
  it("uses open columns with Codex-style row separators", () => {
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: ["| A | B |", "| --- | --- |", "| 1 | 2 |", "| 3 | 4 |"].join("\n"),
        columns: 80,
      }),
      { columns: 80 },
    );

    expect(stripAnsi(output).split("\n")).toEqual([
      " A      B",
      "━━━━━  ━━━━━",
      " 1      2",
      "─────  ─────",
      " 3      4",
    ]);
  });

  it("preserves inline code and links inside table cells", () => {
    const url = "https://example.com/";
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: [
          "| Name | Value |",
          "| --- | --- |",
          `| link | [example](${url}) |`,
          "| code | `pnpm verify` |",
        ].join("\n"),
        columns: 80,
      }),
      { columns: 80 },
    );

    expect(output).toContain(`\u001B]8;;${url}\u0007`);
    expect(output).toContain("\u001B[4m\u001B[36mexample\u001B[39m\u001B[24m");
    expect(output).toContain("\u001B[36mpnpm verify\u001B[39m");
    expect(stripAnsi(output)).not.toContain("[example]");
    expect(stripAnsi(output)).not.toContain("`pnpm verify`");
  });

  it("wraps a long url inside its cell and relinks every wrapped row", () => {
    const url = "https://example.com/very/long/path?token=abcdef123456";
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: ["| Name | Link |", "| --- | --- |", `| alpha | ${url} |`].join("\n"),
        columns: 40,
      }),
      { columns: 40 },
    );

    const open = `]8;;${url}`;
    const visibleLines = stripAnsi(output).split("\n");

    // The cell is narrower than the url, so it must wrap — and stay whole.
    // Drop whitespace so the wrapped URL fragments sit next to each other again.
    expect(output.split(open).length - 1).toBeGreaterThan(1);
    expect(visibleLines.join("").replace(/[│\s]/g, "")).toContain(url);
    expect(output).not.toContain("…");
    // Every line of the grid stays inside the terminal width.
    for (const line of visibleLines) {
      expect(terminalCellWidth(line)).toBeLessThanOrEqual(40);
    }
  });

  it("falls back to key-value records when columns cannot remain readable", () => {
    const output = renderToString(
      createElement(MarkdownViewer, {
        text: ["| Name | Count |", "| --- | --- |", "| alpha | 1 |"].join("\n"),
        columns: 8,
      }),
      { columns: 8 },
    );

    const visibleLines = stripAnsi(output).split("\n");

    expect(visibleLines).toEqual(["Name", " alpha", "Count", " 1"]);
    for (const line of visibleLines) {
      expect(terminalCellWidth(line)).toBeLessThanOrEqual(8);
    }
  });
});

describe("splitStreamingMarkdown", () => {
  it("renders everything when the trailing block is stable", () => {
    const text = "# Title\n\nA paragraph still **growing**";
    expect(splitStreamingMarkdown(text)).toEqual({ stable: text, tail: "" });
  });

  it("holds back an unclosed code fence", () => {
    const text = "Intro line\n\n```ts\nconst value = 1;";
    expect(splitStreamingMarkdown(text)).toEqual({
      stable: "Intro line\n",
      tail: "```ts\nconst value = 1;",
    });
  });

  it("renders a closed code fence", () => {
    const text = "```ts\nconst value = 1;\n```";
    expect(splitStreamingMarkdown(text)).toEqual({ stable: text, tail: "" });
  });

  it("holds back a forming table that has no separator row yet", () => {
    const text = "Lead in\n\n| Name | Count |\n| alpha";
    expect(splitStreamingMarkdown(text)).toEqual({
      stable: "Lead in\n",
      tail: "| Name | Count |\n| alpha",
    });
  });

  it("renders a table once the separator row arrives", () => {
    const text = "| Name | Count |\n| --- | --- |\n| alpha | 1 |";
    expect(splitStreamingMarkdown(text)).toEqual({ stable: text, tail: "" });
  });

  it("holds back incomplete heading and list markers", () => {
    expect(splitStreamingMarkdown("Lead in\n\n## ")).toEqual({
      stable: "Lead in\n",
      tail: "## ",
    });
    expect(splitStreamingMarkdown("Lead in\n\n- ")).toEqual({
      stable: "Lead in\n",
      tail: "- ",
    });
    expect(splitStreamingMarkdown("Lead in\n\n1. ")).toEqual({
      stable: "Lead in\n",
      tail: "1. ",
    });
  });
});

describe("markdown table measurement", () => {
  it("constrains long table columns to the viewport", () => {
    const [block] = parseMarkdownBlocks(
      [
        "| Command | Script | Purpose |",
        "| --- | --- | --- |",
        "| release:reconcile | src/cli/reconcile.ts | compare changed packages against changesets and registry tarballs |",
      ].join("\n"),
    );

    expect(block?.type).toBe("table");
    if (block?.type !== "table") {
      return;
    }

    const layout = markdownTableLayout(block, 60);

    expect(layout.renderedWidth).toBeLessThanOrEqual(60);
    expect(Math.max(...layout.widths)).toBeLessThan(
      terminalCellWidth("compare changed packages against changesets and registry tarballs"),
    );
    expect(markdownTableRowHeight(block.rows[0] ?? [], layout.widths)).toBeGreaterThan(1);
  });

  it("measures rendered inline text instead of markdown source text", () => {
    expect(renderedInlineText("`ast_find_references` and **孤立**")).toBe(
      "ast_find_references and 孤立",
    );
    expect(renderedInlineText("*emphasis*, ~~removed~~, and [label](https://example.com)")).toBe(
      "emphasis, removed, and label",
    );
    expect(renderedInlineText("line one  \nline two")).toBe("line one\nline two");
    expect(renderedInlineText("**bold with *inner***")).toBe("bold with inner");
    expect(terminalCellWidth(renderedInlineText("`abc`"))).toBe(3);
  });

  it("counts CJK and emoji using terminal cell width", () => {
    expect(terminalCellWidth("孤立")).toBe(4);
    expect(terminalCellWidth("✅仍在使用")).toBe(10);
  });
});
