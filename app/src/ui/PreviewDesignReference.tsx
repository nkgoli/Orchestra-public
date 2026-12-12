/** A reference is always a named saved revision. Saving a design is not proof of approval. */
import { useContext, useEffect, useState } from "react";
import { PreviewDesigns } from "./point-context.js";
import { useDesignView, type LoadDesign } from "./use-design-loader.js";

function ScreenPicture({ name, revision, screen, title, load }: {
  name: string; revision: number; screen: string; title: string; load: LoadDesign;
}) {
  const [image, setImage] = useState<string | null>();
  const [dimensions, setDimensions] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setImage(undefined);
    setDimensions("");
    void load.screenImage!(name, revision, screen, controller.signal).then((blob) => {
      if (!controller.signal.aborted) {
        url = URL.createObjectURL(blob);
        setImage(url);
      }
    }).catch(() => { if (!controller.signal.aborted) setImage(null); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [load, name, revision, screen, attempt]);
  return <>
    <figcaption>Design · revision {revision}{dimensions && " · " + dimensions}</figcaption>
    <div>{image === undefined ? <p role="status">Drawing the design…</p> : image === null
      ? <p role="alert">The design image is unavailable. <button type="button" onClick={() => setAttempt(attempt + 1)}>Retry</button></p>
      : <img alt={title + ", design revision " + revision} src={image} onError={() => setImage(null)}
          onLoad={({ currentTarget: img }) => setDimensions(img.naturalWidth + " × " + img.naturalHeight + " px")} />}
      <p>Choose the revision you approved. The latest save can include later edits.</p>
    </div>
  </>;
}

function Revision({ name, latest, load }: { name: string; latest: number; load: LoadDesign }) {
  // Pin the selected revision while newer work arrives. Show history even when a revision has since been superseded.
  const [revision, select] = useState(latest);
  const [id, selectScreen] = useState("");
  const newest = useDesignView(load, name, latest);
  const older = useDesignView(load, name, revision, latest === revision);
  const view = latest === revision ? newest : older;
  const revisions = new Set([latest, revision, ...(newest?.history?.map((entry) => entry.revision) ?? [])]);
  const current = view?.name === name && view.revision === revision ? view : undefined;
  const screen = current?.screens.find((entry) => entry.id === id) ?? current?.screens[0];
  return <>
    <div className="frame-review__bar">
      <label>Revision
        <select value={revision} onChange={(event) => select(Number(event.target.value))}>
          {[...revisions].sort((a, b) => b - a).map((value) =>
            <option key={value} value={value}>{value}{value === latest ? " (latest)" : ""}</option>)}
        </select>
      </label>
      {screen && <label>Screen
        <select value={screen.id} onChange={(event) => selectScreen(event.target.value)}>
          {current!.screens.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
        </select>
      </label>}
    </div>
    {view === null ? <p role="alert">This saved design could not be read.</p> : !screen
      ? <p role="status">Reading the saved design…</p>
      : <ScreenPicture key={JSON.stringify([revision, screen.id])} name={name} revision={revision}
          screen={screen.id} title={screen.title} load={load} />}
  </>;
}

/** Saved project screens only. Never inject design HTML into the main application. */
export function PreviewDesignReference() {
  const { designs, load } = useContext(PreviewDesigns);
  const [name, select] = useState(designs[0]?.name);
  const design = designs.find((entry) => entry.name === name);
  return <figure aria-label="Saved design reference">
    {!designs.length || !load?.screenImage
      ? <p>There are no saved design screens available to compare in this project.</p>
      : <>
        <label>Reference design
          <select value={name} onChange={(event) => select(event.target.value)}>
            {!design && <option value={name} disabled>Choose a saved design</option>}
            {designs.map((entry) => <option key={entry.name} value={entry.name}>{entry.title}</option>)}
          </select>
        </label>
        {design && <Revision key={design.name} name={design.name} latest={design.revision} load={load} />}
      </>}
  </figure>;
}
