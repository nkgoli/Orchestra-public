/** Visible-only cover cards for sealed Studio inputs. A missing or invalid source never prevents opening the other cards. */
import { useEffect, useRef, useState } from "react";
import { parseStudioRecipe, type ReviewSource, type StudioRecipe } from "@orchestra/schemas/wire/artifact-review";
import type { ArtifactReviewPort } from "../client/artifact-review.js";

const symbols = {
  lesson_create: ["Lesson", "M4 9 20 2l16 7-16 7L4 9Zm6 4v10q10 7 20 0V13M36 10v13"],
  document_create: ["Document", "M10 2h13l7 7v20H10zM23 2v8h7M15 15h10M15 20h10M15 25h5"],
  presentation_create: ["Slides", "M4 3h32v19H4zM20 22v7M12 30l8-5 8 5M16 8l9 5-9 4z"],
  dashboard_create: ["Dashboard", "M4 3v25h32M11 23v-8M20 23V5M29 23V11"],
  workflow_create: ["Workflow", "M3 2h12v10H3zM25 19h12v10H25zM15 7h16v8m-5-4 5 5 5-5M25 24H9v-8m-5 4 5-5 5 5"],
  cad_create: ["CAD", "M20 2 34 9v14l-14 7-14-7V9zM6 9l14 7 14-7M20 16v14M13 6l14 7"],
} as const;

function count(n: number, label: string) { return n + " " + label + (n === 1 ? "" : "s"); }

function caption(recipe: StudioRecipe) {
  switch (recipe.tool) {
    case "lesson_create": return count(recipe.arguments.questions.length, "question");
    case "document_create": return count(recipe.arguments.sections.length, "chapter");
    case "presentation_create": return count(recipe.arguments.slides.length, "slide");
    case "dashboard_create": return recipe.arguments.series.length + " series";
    case "workflow_create": return count(recipe.arguments.rows.length, "row");
    case "cad_create": return [recipe.arguments.width, recipe.arguments.depth, recipe.arguments.height].join(" × ") + " mm";
  }
}

/** Use the same two-request queue as image thumbnails. Only the inspector enables review actions. */
export default function StudioCover({ file, client, queue }: {
  file: ReviewSource; client: ArtifactReviewPort; queue: (load: (signal: AbortSignal) => Promise<void>) => () => void;
}) {
  const target = useRef<HTMLSpanElement>(null);
  const [data, setData] = useState<{ title: string; kind: StudioRecipe["tool"]; detail: string }>();
  const { workItemId, submissionId, outputRevision, path } = file;
  useEffect(() => {
    setData(undefined);
    let disposed = false;
    let cancel: (() => void) | undefined;
    const read = () => queue(async signal => {
      const source = await client.file({ workItemId, submissionId, outputRevision, path }, signal);
      signal.throwIfAborted();
      const recipe = parseStudioRecipe(new Uint8Array(source));
      setData({ title: recipe.arguments.title, kind: recipe.tool, detail: caption(recipe) });
    });
    if (!target.current || typeof IntersectionObserver === "undefined") return read();
    const observer = new IntersectionObserver(entries => {
      if (disposed || cancel || !entries.at(-1)?.isIntersecting) return;
      observer.disconnect();
      cancel = read();
    });
    observer.observe(target.current);
    return () => { disposed = true; observer.disconnect(); cancel?.(); };
  }, [workItemId, submissionId, outputRevision, path, client, queue]);
  return <span ref={target} className="ar-thumb ar-studio-cover" data-tool={data?.kind}>
    {data ? <>
      <span className="ar-studio-type"><svg aria-hidden="true" width="32" height="26" viewBox="0 0 40 32" fill="none"
        stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"><path d={symbols[data.kind][1]} /></svg>
        {symbols[data.kind][0]}</span>
      <span className="ar-studio-name">{data.title}</span>
      <span className="ar-studio-count">{data.detail}</span>
    </> : "Studio recipe"}
  </span>;
}
