/** Preview PDF bytes in a dedicated worker with bounded page rendering and text extraction. Scripting, forms and interactive link layers are not created. */
import { useEffect, useRef, useState } from "react";
import { getDocument, PDFWorker } from "pdfjs-dist";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { OutputMediaContent } from "../core/workspace-tabs.js";

const MAX_CANVAS_PIXELS = 8_000_000;
const PREVIEW_TIMEOUT_MS = 20_000;

/** UI-160/ADR-075: canvas/text only; never instantiate PDF scripting, forms or link layers. */
export default function WorkspacePdfView({ file }: { readonly file: OutputMediaContent }) {
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [failure, setFailure] = useState("");
  const [pageNumber, setPageNumber] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(640);
  const [rendering, setRendering] = useState(true);
  const [pageText, setPageText] = useState("");
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const disposeDocument = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    let live = true;
    setDocument(undefined);
    setFailure("");
    setPageNumber(1);
    let nativeWorker: Worker | undefined;
    let pdfWorker: PDFWorker | undefined;
    let loading: PDFDocumentLoadingTask;
    try {
      // Own a real dedicated worker: do not permit PDF.js to fall back to main-thread parsing.
      nativeWorker = new Worker(workerUrl, { type: "module" });
      pdfWorker = PDFWorker.create({ port: nativeWorker, verbosity: 0 });
      // Only packaged support assets may load. PDF bytes never become a navigation URL.
      const assets = new URL("pdfjs/", window.location.href).href;
      loading = getDocument({
        worker: pdfWorker,
        data: file.bytes.slice(),
        cMapUrl: `${assets}cmaps/`, cMapPacked: true,
        standardFontDataUrl: `${assets}standard_fonts/`, wasmUrl: `${assets}wasm/`,
        useWasm: false, disableFontFace: true, useSystemFonts: false,
        enableXfa: false, stopAtErrors: true, verbosity: 0,
        maxImageSize: MAX_CANVAS_PIXELS, canvasMaxAreaInBytes: MAX_CANVAS_PIXELS * 4,
      });
    } catch {
      pdfWorker?.destroy();
      nativeWorker?.terminate();
      setFailure("The isolated PDF worker could not start.");
      return;
    }

    /** Tear down the loading task and both worker handles when loading expires, the file changes or the view closes. */
    const dispose = () => {
      void loading.destroy().catch(() => undefined);
      pdfWorker?.destroy();
      nativeWorker?.terminate();
    };
    disposeDocument.current = dispose;
    const timeout = window.setTimeout(() => {
      if (!live) return;
      live = false;
      setFailure("PDF preview timed out. Close the tab and try a smaller document.");
      dispose();
    }, PREVIEW_TIMEOUT_MS);
    void loading.promise.then((pdf) => {
      if (live) setDocument(pdf);
    }, (error: unknown) => {
      if (live) setFailure(error instanceof Error && error.name === "PasswordException"
        ? "Password-protected PDFs cannot be previewed."
        : "PDF preview unavailable. The document may be incomplete or damaged.");
    }).finally(() => window.clearTimeout(timeout));

    return () => {
      live = false;
      window.clearTimeout(timeout);
      dispose();
      if (disposeDocument.current === dispose) disposeDocument.current = undefined;
    };
  }, [file]);

  useEffect(() => {
    const element = viewport.current;
    if (element === null) return;

    /** Fit the page to the preview viewport with padding and a minimum usable width. */
    const measure = () => setWidth(Math.max(160, element.clientWidth - 32));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);

    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (document === undefined || canvas.current === null) return;
    let live = true;
    let task: RenderTask | undefined;
    let page: PDFPageProxy | undefined;
    const target = canvas.current;
    setRendering(true);
    setPageText("");
    const timeout = window.setTimeout(() => {
      if (!live) return;
      live = false;
      task?.cancel();
      setFailure("PDF page preview timed out. Close the tab and try a smaller document.");
      disposeDocument.current?.();
    }, PREVIEW_TIMEOUT_MS);

    void (async () => {
      page = await document.getPage(pageNumber);
      if (!live) return;
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(width / base.width * zoom, Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)));
      const view = page.getViewport({ scale });
      if (!Number.isFinite(view.width) || !Number.isFinite(view.height) || view.width < 1 || view.height < 1) {
        throw new Error("PDF_PAGE_SIZE_INVALID");
      }
      target.width = Math.floor(view.width);
      target.height = Math.floor(view.height);
      task = page.render({ canvas: target, viewport: view });
      await task.promise;
      const text = await page.getTextContent();
      if (live) {

        setPageText(text.items.map((item) => "str" in item ? item.str : "").join(" ").slice(0, 100_000));
        setRendering(false);
      }
    })().catch(() => {
      if (live) setFailure("This PDF page could not be rendered.");
    }).finally(() => {
      window.clearTimeout(timeout);
      page?.cleanup();
    });

    return () => {
      live = false;
      task?.cancel();
      window.clearTimeout(timeout);
      // Release the backing pixels when changing pages, zoom or closing the tab.
      target.width = 0;
      target.height = 0;
    };
  }, [document, pageNumber, width, zoom]);

  return (
    <div className="workspace-media">
      <nav className="workspace-media__toolbar" aria-label="PDF controls">
        <button type="button" disabled={document === undefined || pageNumber <= 1 || failure !== ""} onClick={() => setPageNumber((value) => value - 1)}>Previous</button>
        <span aria-live="polite">{failure !== "" ? "PDF unavailable" : document === undefined ? "Opening PDF..." : `Page ${pageNumber} of ${document.numPages}`}</span>
        <button type="button" disabled={document === undefined || pageNumber >= document.numPages || failure !== ""} onClick={() => setPageNumber((value) => value + 1)}>Next</button>
        <button type="button" aria-label="Zoom out" disabled={document === undefined || failure !== "" || zoom <= 0.5} onClick={() => setZoom((value) => Math.max(0.5, value - 0.25))}>−</button>
        <button type="button" disabled={document === undefined || failure !== ""} onClick={() => setZoom(1)}>Fit width</button>
        <button type="button" aria-label="Zoom in" disabled={document === undefined || failure !== "" || zoom >= 3} onClick={() => setZoom((value) => Math.min(3, value + 0.25))}>+</button>
      </nav>
      <div className="workspace-media__viewport workspace-media__viewport--pdf" ref={viewport}>
        {failure !== "" ? <div className="workspace-tabs__state" role="alert">{failure}</div> : <>
          {rendering && <p role="status">Rendering PDF page...</p>}
          <canvas ref={canvas} hidden={rendering} role="img" aria-label={`PDF page ${pageNumber}`} />
        </>}
      </div>
      {failure === "" && pageText !== "" && <details className="workspace-media__text"><summary>Page text</summary><p>{pageText}</p></details>}
      <p className="workspace-file__notice">Unverified project file · Read-only preview. PDF scripts, links and forms are inactive.</p>
    </div>
  );
}
