/** Inject optional native window controls into the component tree without granting desktop capabilities to browser fixtures. */

import { createContext, lazy, Suspense, useContext } from "react";
import type { WindowChromePort } from "../shell/ports.js";

/** The host injects native chrome; browser fixtures never infer desktop authority. */
export const WindowChromeContext = createContext<WindowChromePort | undefined>(undefined);
const WindowChrome = lazy(() => import("./WindowChrome.js"));

/** Lazy-render window controls only when the host supplied a chrome port, using no loading placeholder. */
export function WindowChromeSlot({ modal = false }: { readonly modal?: boolean }) {
  const port = useContext(WindowChromeContext);
  return port === undefined ? null : <Suspense fallback={null}><WindowChrome port={port} modal={modal} /></Suspense>;
}
