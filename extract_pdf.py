"""Detect PDF pages (PyMuPDF vs Docling OCR) and stream extracted pages immediately as NDJSON."""
import json
import sys
import time


def classify_pages(pdf_path: str, mode: str):
    import pymupdf

    plan = []
    with pymupdf.open(pdf_path) as doc:
        total = len(doc)
        for i, page in enumerate(doc, start=1):
            t0 = time.perf_counter()
            txt = (page.get_text("text") or "").strip()
            ms = int((time.perf_counter() - t0) * 1000)
            alnum = sum(ch.isalnum() for ch in txt)
            has_images = len(page.get_images(full=False)) > 0

            if mode == "docling":
                kind = "docling"
            elif mode == "pymupdf":
                kind = "pymupdf" if txt else "empty"
            else:
                if alnum >= 25 or (not has_images and alnum >= 5):
                    kind = "pymupdf"
                elif has_images:
                    kind = "docling"
                elif txt:
                    kind = "pymupdf"
                else:
                    kind = "empty"

            plan.append({
                "page": i,
                "kind": kind,
                "text": txt if kind == "pymupdf" else "",
                "ms": ms,
            })
    return total, plan


def emit(out, payload: dict) -> None:
    out.write(json.dumps(payload, ensure_ascii=True) + "\n")
    out.flush()


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")

    if len(sys.argv) < 2:
        print(json.dumps({"type": "error", "error": "Missing PDF path"}))
        return 1

    pdf_path = sys.argv[1]
    mode = (sys.argv[2] if len(sys.argv) > 2 else "auto").strip().lower()
    stream_mode = "--stream" in sys.argv[3:]
    out_path = next((a for a in sys.argv[3:] if a != "--stream"), None)

    ndjson_out = sys.stdout
    if stream_mode:
        # Keep third-party library logs off stdout so NDJSON framing stays clean.
        sys.stdout = sys.stderr

    try:
        total, plan = classify_pages(pdf_path, mode)
    except Exception as exc:
        if stream_mode:
            emit(ndjson_out, {"type": "error", "error": f"PDF inspection failed: {exc}"})
        else:
            print(json.dumps({"error": f"PDF inspection failed: {exc}"}))
        return 1

    digital_count = sum(1 for p in plan if p["kind"] == "pymupdf")
    scanned_count = sum(1 for p in plan if p["kind"] == "docling")
    readable = [p for p in plan if p["kind"] != "empty"]

    if not readable:
        msg = {"type": "error", "error": "No readable text or images found in PDF"}
        if stream_mode:
            emit(ndjson_out, msg)
        else:
            print(json.dumps({"error": msg["error"]}))
        return 1

    if stream_mode:
        emit(ndjson_out, {
            "type": "info",
            "pages": total,
            "readable_pages": len(readable),
            "digital_pages": digital_count,
            "scanned_pages": scanned_count,
            "last_readable_page": readable[-1]["page"],
        })

    converter = None
    collected = []
    used_extractors = set()

    for item in readable:
        page_num = item["page"]
        if item["kind"] == "pymupdf":
            text = item["text"]
            ms = item["ms"]
            extractor = "pymupdf"
        else:
            t0 = time.perf_counter()
            try:
                if converter is None:
                    from docling.document_converter import DocumentConverter
                    converter = DocumentConverter()
                result = converter.convert(pdf_path, page_range=(page_num, page_num))
                doc = result.document
                text = (doc.export_to_markdown() or "").strip()
                if not text and hasattr(doc, "export_to_text"):
                    text = (doc.export_to_text() or "").strip()
                extractor = "docling"
                ms = int((time.perf_counter() - t0) * 1000)
            except Exception as exc:
                if mode == "docling":
                    if stream_mode:
                        emit(ndjson_out, {"type": "error", "error": f"Docling failed on page {page_num}: {exc}"})
                    else:
                        print(json.dumps({"error": f"Docling failed on page {page_num}: {exc}"}))
                    return 1
                text = ""
                extractor = "docling"
                ms = int((time.perf_counter() - t0) * 1000)

        if not text:
            continue

        used_extractors.add(extractor)
        if stream_mode:
            emit(ndjson_out, {
                "type": "page",
                "page": page_num,
                "total": total,
                "extractor": extractor,
                "ms": ms,
                "text": text,
            })
        else:
            collected.append(f"--- Page {page_num} ---\n{text}")

    if not used_extractors:
        msg = {"type": "error", "error": "No readable text found in PDF"}
        if stream_mode:
            emit(ndjson_out, msg)
        else:
            print(json.dumps({"error": msg["error"]}))
        return 1

    if stream_mode:
        emit(ndjson_out, {"type": "done", "pages": total})
        return 0

    payload = {
        "extractor": "docling" if "docling" in used_extractors and "pymupdf" not in used_extractors else (
            "mixed" if len(used_extractors) > 1 else next(iter(used_extractors))
        ),
        "pages": total,
        "text": "\n\n".join(collected),
    }
    encoded = json.dumps(payload, ensure_ascii=False)
    if out_path:
        with open(out_path, "w", encoding="utf-8") as fh:
            fh.write(encoded)
    else:
        print(encoded)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
