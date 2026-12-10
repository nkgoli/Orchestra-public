/**
 * ADR-389 stage B: the project's pictures a design shows, each read once through the service as the
 * human may see it and kept as an object URL for this view, and the pictures the Picture field offers,
 * listed when the human asks. The app's WebView policy already admits blob: images; nothing here
 * reaches anything but the service.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesignImageChoice } from "../core/project-designs.js";
import type { DesignPictures } from "./design-catalog.js";

/** At most this many pictures are read for one view; the others draw as placeholders. */
const MAX_PICTURES = 48;

/** Reads one picture by its design image reference. */
export type ReadDesignPicture = (image: string, signal: AbortSignal) => Promise<Blob>;

/** The pictures a design shows and the picker's choices; none without a way to read pictures. */
export function useDesignPictures(read: ReadDesignPicture | undefined, wanted: readonly string[],
  list?: ((signal: AbortSignal) => Promise<readonly DesignImageChoice[]>) | undefined): DesignPictures | undefined {
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [choices, setChoices] = useState<DesignPictures["choices"]>();
  // Pictures that could not be read stay placeholders for this view.
  const failed = useRef(new Set<string>());
  const shown = useRef(urls);
  shown.current = urls;
  const listing = useRef<AbortController | undefined>(undefined);
  // The picker's choices are read too, so each shows its picture.
  const offered = Array.isArray(choices) ? choices.map(({ image }) => image) : [];
  const key = [...new Set([...wanted, ...offered])].slice(0, MAX_PICTURES).join("\n");

  useEffect(() => {
    if (read === undefined || key === "") return undefined;
    const controller = new AbortController();
    for (const image of key.split("\n")) {
      if (shown.current.has(image) || failed.current.has(image)) continue;
      void read(image, controller.signal).then((blob) => {
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        setUrls((current) => {
          if (current.has(image)) { URL.revokeObjectURL(url); return current; }
          return new Map(current).set(image, url);
        });
      }, () => { if (!controller.signal.aborted) failed.current.add(image); });
    }
    return () => controller.abort();
  }, [read, key]);
  // The object URLs end with the view.
  useEffect(() => () => {
    listing.current?.abort();
    for (const url of shown.current.values()) URL.revokeObjectURL(url);
  }, []);

  const loadChoices = useCallback(() => {
    if (list === undefined) return;
    listing.current?.abort();
    const controller = new AbortController();
    listing.current = controller;
    setChoices("loading");
    void list(controller.signal).then((found) => { if (!controller.signal.aborted) setChoices(found); },
      () => { if (!controller.signal.aborted) setChoices("failed"); });
  }, [list]);

  return useMemo((): DesignPictures | undefined => read === undefined ? undefined : {
    src: (image) => urls.get(image),
    ...(list === undefined ? {} : { choices, loadChoices }),
  }, [read, list, urls, choices, loadChoices]);
}
