/** Own the decoded files for one Studio visit. A source change retires the stage before releasing an obsolete GPU resource. */
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { SRGBColorSpace, Texture } from "three";
import { reviewBytes, type ArtifactReviewPort } from "../client/artifact-review.js";
import { openReviewModel } from "./asset-glb.js";
import { layoutSources, sceneImage, type Layout, type Source } from "./scene-layout.js";
import { createSceneStage, type SceneFiles } from "./scene-stage.js";

function fileCache(client: ArtifactReviewPort) {
  const files: SceneFiles = { models: new Map(), textures: new Map() };
  const entries = new Map<string, () => void>();
  function prune(keep: Source[]) {
    for (const [key, release] of entries) {
      if (keep.some(s => JSON.stringify(s.pin) === key)) continue;
      release();
      entries.delete(key);
    }
  }
  return {
    close() { prune([]); },
    prune,
    async load(request: Source[], signal: AbortSignal, importing: boolean) {
      // Retain the last good files until the imported scene has actually rendered.
      if (!importing) prune(request);
      // Acquiring serially bounds transient allocations. Never publish a late decode into a newer scene.
      for (const { pin, file, kind } of request) {
        const key = JSON.stringify(pin), id = pin.assetId;
        if (entries.has(key)) continue;
        if (kind === "model3d") {
          const model = await openReviewModel(await reviewBytes(client, file, signal));
          if (signal.aborted) { model.dispose(); signal.throwIfAborted(); }
          files.models.set(id, model);
          entries.set(key, () => { model.dispose(); files.models.delete(id); });
        } else {
          const image = await sceneImage(file, client, signal);
          if (signal.aborted) { image.close(); signal.throwIfAborted(); }
          const texture = new Texture(image);
          texture.colorSpace = SRGBColorSpace;
          texture.flipY = false;
          texture.needsUpdate = true;
          files.textures.set(id, texture);
          entries.set(key, () => { texture.dispose(); image.close(); files.textures.delete(id); });
        }
      }
      return files;
    },
  };
}

/** Preserve the camera and shared models across edits. Abort pending reads on removal, retry, project change or unmount. */
export function useSceneStage(client: ArtifactReviewPort, sources: Source[], layout: Layout, selected: number,
  select: (index: number) => void, move: (index: number, position: { x: number; z: number }) => void, importing: boolean) {
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<ReturnType<typeof createSceneStage> | undefined>(undefined);
  const cache = useMemo(() => fileCache(client), [client]);
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ key: string; files?: SceneFiles; error?: string }>();
  const [drawn, setDrawn] = useState<{ layout: Layout; error?: string }>();
  const editError = drawn?.layout === layout ? drawn.error : undefined;
  const [time, seek] = useState(0);
  const [playing, play] = useState(false);
  const picked = useEffectEvent(select);
  const moved = useEffectEvent(move);
  let request: Source[] = [], problem = "";
  try { request = layoutSources(layout, sources); }
  catch (error) { problem = (error as Error).message; }
  // Fresh library objects and duplicate placements must not interrupt the orbit or trigger another file read.
  const key = JSON.stringify([attempt, problem, request.map(source => source.pin)]);
  const current = result?.key === key ? result : undefined;
  const files = current?.files;
  const duration = Math.max(0, ...layout.objects.map(item =>
    files?.models.get(item.assetId)?.clips[item.clip]?.clip.duration ?? 0));

  useEffect(() => {
    const controller = new AbortController(), target = host.current!;
    const fail = (error: string) => {
      if (controller.signal.aborted) return;
      stage.current?.close();
      stage.current = undefined;
      setResult({ key, error });
    };
    // A rapid A → B → A switch must await the new stage even if the first A completed.
    setResult(undefined);
    play(false);
    seek(0);
    setDrawn(undefined);
    if (problem) { cache.close(); return; }
    void cache.load(request, controller.signal, importing).then(files => {
      if (controller.signal.aborted) return;
      try {
        stage.current = createSceneStage(target, {
          select: index => picked(index), move: (index, point) => moved(index, point),
          lost: () => fail("Graphics disconnected. Reopen the scene to continue."),
        });
        setResult({ key, files });
      } catch { fail("3D Studio needs WebGL 2. Check graphics support and reopen the scene."); }
    }, () => fail("Couldn’t verify or open a scene file. Try again or remove the model or texture."));
    return () => { controller.abort(); stage.current?.close(); stage.current = undefined; };
  }, [cache, key]);

  useEffect(() => () => cache.close(), [cache]);
  const frameTime = useEffectEvent(() => time);
  useEffect(() => {
    if (!files || !stage.current) return;
    try {
      for (const item of layout.objects) {
        if (item.clip >= 0 && !files.models.get(item.assetId)?.clips[item.clip])
          throw new Error("A saved animation is unavailable. Choose another clip.");
      }
      stage.current.update(layout, files, selected, importing ? 0 : frameTime());
      if (importing) cache.prune(request);
      setDrawn({ layout });
    } catch (error) {
      play(false);
      const message = (error as Error).message;
      setDrawn({ layout, error: /^(This scene is too detailed|A saved animation)/u.test(message) ? message :
        "Unable to draw the scene. Remove the last model." });
    }
  }, [files, layout, selected]);
  useEffect(() => {
    if (!duration) { play(false); seek(0); return; }
    if (!playing) { seek(value => Math.min(value, duration)); return; }
    const start = performance.now() - (frameTime() >= duration ? 0 : frameTime() * 1000);
    let token = 0;
    function tick(now: number) {
      const next = Math.max(0, Math.min(duration, (now - start) / 1000));
      seek(next);
      if (next >= duration) play(false);
      else token = requestAnimationFrame(tick);
    }
    token = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(token);
  }, [playing, duration]);
  useEffect(() => { if (files && !editError) stage.current?.seek(time); }, [time, files, editError]);

  return { host, stage, files, duration, time, playing, play, rendered: !!files && drawn?.layout === layout && !editError,
    error: problem || current?.error || editError,
    reopen: () => retry(attempt + 1), scrub: (seconds: number) => { play(false); seek(seconds); } };
}
