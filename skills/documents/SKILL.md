---
description: Reading what a PDF, a scan, a photo of text, a Word or a PowerPoint file says. Read this before you install or write anything to parse such a file.
---

# Reading documents

The `ocr` tool reads these files as they are and returns their text as Markdown, page by page, tables and formulas
included: PDF, Word (doc, docx), PowerPoint (ppt, pptx) and images of text. It needs nothing installed on the machine,
and it works on scans and photos, where a text extractor returns nothing.

1. The file must be on the machine you work on. One that is on the web you fetch first, with `curl -L -o <file> <url>`
   in bash; check that what arrived is the document and not an error page (`file <file>`, its size).
2. Call `ocr` with the file's path. Do not install pdfplumber, PyMuPDF, python-docx, tesseract or the like first, and do
   not write a parser: that costs minutes, and fails on scans.
3. A long document comes back cut after about 256 KB, with the whole text saved to a file on your machine, whose path
   the result tells. Search that file with `grep -n` and read the parts you need with `read`; do not call `ocr` again
   for the same document.
4. When the result names pages it could not finish, say so in your answer: do not guess what they hold.

Use other tools for what `ocr` does not take or give: spreadsheets and CSV (a library, or a command), a PDF with a
password, a page as a picture (`read` shows an image), or a file of more than 100 MB or 1000 pages.
