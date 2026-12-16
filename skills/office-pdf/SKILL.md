---
name: office-pdf
description: "PDF parsing (uv + pdfplumber / pypdf): use this for reading or extracting text/tables from any PDF. PDF generation: author print-ready HTML in the current workspace, then print it with the `shengxue_print_pdf` tool (Shengxue bundled Chromium). Hard rule: never use PyMuPDF / fitz (AGPL)."
---

# office-pdf — generate and parse PDF

Two independent paths: **generate** a PDF from HTML using Shengxue's bundled Chromium, and **parse** an existing PDF with permissively-licensed Python libraries.

## License hard rule (non-negotiable)

**Never use PyMuPDF / `fitz` / `pymupdf` — it is AGPL and must not enter the product.** Also avoid any tool that shells out to it. Allowed parsers are `pdfplumber` (MIT) and `pypdf` (BSD) only. For rendering, use the bundled Chromium — not `wkhtmltopdf`, not LibreOffice, not a system-installed browser.

## Runtime contract

- `uv` must be on `PATH` for the **parse** path. Parsing runs through `uv run`; the runtime injects the package-mirror environment variables so `uv` resolves `pdfplumber` / `pypdf` from the internal mirror. You do not configure the mirror.
- **If `uv` is missing** (parse path), stop and report exactly: `office-pdf parsing requires 'uv' on PATH, but 'uv --version' failed. This is an environment problem — uv should be provisioned by the Shengxue runtime. Do not fall back to system pip; report the missing uv instead.`
- The skill directory ships read-only inside the app bundle. **Never write into it.** Work in a fresh directory.

## Path 1 — Generate (HTML → Chromium printToPDF)

Shengxue bundles its own Chromium; the PDF is produced by that engine's `Page.printToPDF` (Chrome DevTools Protocol) driving your HTML. No external browser install, no wkhtmltopdf, no LibreOffice.

Author a **self-contained HTML file** built for print:

- Set page geometry with `@page { size: A4; margin: 18mm; }` (or `Letter`, or an explicit `size: 210mm 297mm`).
- Inline all CSS and, where practical, images (as `data:` URIs) so the page renders without network fetches.
- Use `page-break-before/after` / `break-inside: avoid` to control pagination; design against print CSS, not screen scroll.
- Prefer real text and CSS/SVG vector graphics over rasterized screenshots so the PDF stays selectable and crisp.

Then render it with the `shengxue_print_pdf` tool. Pass the workspace-relative HTML path in `html_path`; `output_filename` is optional. The tool uses Shengxue's bundled Chromium (`printToPDF`) in the desktop host, writes the PDF beside the HTML file, checks the `%PDF-` signature, and returns the saved path. Do not shell out to a system browser, wkhtmltopdf, LibreOffice, or a Python PDF writer. If the tool itself errors, report the error instead of substituting another renderer.

### Windows hard rule — never emit a bare `*.ps1` call

On Windows the default PowerShell execution policy (Restricted / RemoteSigned) refuses unsigned scripts: `& 'path\script.ps1'` fails with `UnauthorizedAccess / PSSecurityException`. So:

- Do **not** author a `build_pdf.ps1` (or any `.ps1`) and call it with `&` or `powershell -File` without a policy flag.
- Do not invoke a browser executable directly; `shengxue_print_pdf` is the print entry point.
- If a PowerShell wrapper is genuinely required for unrelated file preparation, invoke it as `powershell -NoProfile -ExecutionPolicy Bypass -File script.ps1` so it runs on a stock Windows machine.

## Path 2 — Parse (uv + pdfplumber / pypdf)

`SKILL_DIR` is the skill's base directory **as a plain filesystem path** — copy the line labeled "Base directory as a plain filesystem path" from the skill-load output. Do **not** use the `file://` URL form; if only a `file://` URL is available, strip the `file://` prefix first.

```bash
SKILL_DIR="<plain filesystem path from the skill-load output, no file:// prefix>"
uv --version >/dev/null 2>&1 || { echo "office-pdf parsing requires 'uv' on PATH, but 'uv --version' failed. This is an environment problem — uv should be provisioned by the Shengxue runtime. Do not fall back to system pip; report the missing uv instead."; exit 1; }
mkdir -p work && cp "$SKILL_DIR/pyproject.toml" work/pyproject.toml   # pdfplumber (MIT) + pypdf (BSD)
```

The shipped `pyproject.toml` pins both parsers so either import resolves offline, but you only need **one** per task — choose by need, both run from `work/`:

- **`pdfplumber`** — layout-aware text and **table** extraction; use when you need columns, tables, or word positions.
  ```bash
  uv run python -c "import pdfplumber,sys; \
  [print(p.extract_text() or '') for p in pdfplumber.open(sys.argv[1]).pages]" input.pdf
  ```
- **`pypdf`** — fast plain-text, metadata, page count, and split/merge; use for quick text or manipulation.
  ```bash
  uv run python -c "from pypdf import PdfReader; import sys; r=PdfReader(sys.argv[1]); \
  print(len(r.pages), 'pages'); print(r.pages[0].extract_text())" input.pdf
  ```

If text extraction returns empty, the PDF is likely scanned images — say so and stop; do not reach for PyMuPDF or any AGPL OCR-render path.
