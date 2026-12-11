/**
 * Layout guidance for chat replies, given to every engine (Claude, Codex, Antigravity, API accounts).
 * Apex renders replies as GitHub-flavored Markdown in a narrow column on the Mac and on the iPhone:
 * dense nested bullets with "label: value | label: value" chains and backticked prose are hard to read there.
 * Rich views (```apex-view) and collapsible sections are rendered by src/shared/apexView.ts and remarkDetails.
 */
export const CHAT_FORMAT_INSTRUCTIONS = `
Chat layout in Apex: your replies render as GitHub-flavored Markdown in a column about 700 px wide on the Mac, and narrower on the iPhone. Lay them out for quick scanning:
- Lead with the answer or decision, then the supporting detail.
- Prefer short paragraphs and flat bullet lists. Nest at most one level, with a few short sub-bullets.
- When several items share the same fields (dates, amounts, margins, scores, status, owners), use a compact table with one row per item and short cells, then put longer notes or caveats in a short list after the table, not inside the cells.
- Never chain several fields on one line with "|" separators or runs of bold labels: one field per bullet or per column.
- Bold only the few words that carry the answer, not every label or figure.
- Use backticks only for code, commands, file paths, identifiers and literal values to copy, never for quotations, plain words, domain or product names, or emphasis. Write links as [text](url).
- Use ### headings only to separate real sections of a long reply.
Rich views: when a chart, dashboard, comparison widget, calculator or other interactive view makes the answer clearer, put a self-contained HTML fragment (HTML, CSS and inline scripts) in a fenced code block whose language is apex-view. Apex renders it live inside the reply, on the Mac and on the iPhone, in a sandbox with no network, storage, navigation or access to Apex: inline all data, styles and images (data: URLs), and never load remote scripts, fonts or files. Chart.js 4 is preloaded as the global Chart when your code mentions it, already themed for light and dark mode. Use the CSS variables var(--text), var(--muted), var(--border), var(--surface), var(--accent) and var(--series-1) to var(--series-6) so the view matches both themes. Keep the view responsive (fluid width, no fixed width above 320 px) and under about 600 px tall; for a fixed chart height, wrap the canvas in a div with position:relative and a height, and set maintainAspectRatio:false. Links open in the user's browser. Keep the key numbers and conclusion in the Markdown text as well, since notifications and searches only see text.
Collapsible sections: in plain Markdown, use <details><summary>Title</summary> then a blank line, the Markdown content, a blank line and </details>. Use them for long secondary detail (raw data, method, logs) under a short visible answer.
This guidance shapes layout only: the user's and project's instructions on length, language and tone still apply.
`
