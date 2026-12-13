import { describe, expect, test } from "bun:test";
import { renderAgentMarkdown } from "../web/src/agent-markdown";

describe("agent math", () => {
  test("renders both inline delimiters inside Markdown", () => {
    const html = renderAgentMarkdown(String.raw`- **Pressure $P_1$** and \(\frac{nRT}{V}\)`);
    expect(html).toContain('<li><strong>Pressure <span class="katex">');
    expect(html).toContain("<mfrac>");
    expect(html).not.toContain("katex-display");
  });

  test("renders multiline equations without interpreting list markers or emphasis", () => {
    const html = renderAgentMarkdown("$$\na * b\n- c * d\n$$\n\\[x^2\\]");
    expect(html.match(/class="katex-display"/g)).toHaveLength(2);
    expect(html).not.toContain("<li>");
    expect(html).not.toContain("<em>");
  });

  test("leaves code, prices and unfinished formulas alone", () => {
    const html = renderAgentMarkdown("Costs $5 or $10. `$x$`\n```text\n$$y$$\n```\n$$x + 1");
    expect(html).toContain("Costs $5 or $10. <code>$x$</code>");
    expect(html).toContain("<code>$$y$$</code>");
    expect(html).toContain("$$x + 1");
    expect(html).not.toContain("katex");
  });

  test("escapes malformed formulas and disallows HTML and external resources", () => {
    const html = renderAgentMarkdown(String.raw`$\badcommand{<img>}$ and $\includegraphics{https://example.org/a}$`);
    expect(html).toContain("&lt;img&gt;");
    expect(html).not.toContain("<img");
  });
});
