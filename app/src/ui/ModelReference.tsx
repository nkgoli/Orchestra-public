/** Local visual comparison only. The review renderer and its optional feedback capture never contain this pane. */
import { useEffect, useRef, useState } from "react";
import type { ReviewAsset } from "@orchestra/schemas/wire/artifact-review";
import type { ArtifactReviewPort } from "../client/artifact-review.js";
import { resolveSource, sceneImage, sceneSources, type Pin } from "./scene-layout.js";

export type References = { client: ArtifactReviewPort; assets: readonly ReviewAsset[] };

/** Show a pinned library image or a local PNG/JPEG beside the model. Release decoded images on replacement and close. */
export function ModelReference({ client, assets }: References) {
  const images = sceneSources(assets).filter(source => source.kind === "image");
  const [choice, choose] = useState<File | Pin>();
  const source = choice && ("sha256" in choice ? resolveSource(images, choice, "image")?.file : choice);
  const [error, setError] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    setError(false);
    const target = canvas.current;
    if (!source || !target) return;
    const controller = new AbortController();
    void sceneImage(source, client, controller.signal).then(image => {
      try {
        if (controller.signal.aborted) return;
        const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
        target.width = Math.max(1, Math.round(image.width * scale));
        target.height = Math.max(1, Math.round(image.height * scale));
        const context = target.getContext("2d");
        if (context) context.drawImage(image, 0, 0, target.width, target.height);
        else setError(true);
      } finally { image.close(); }
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => { controller.abort(); target.width = target.height = 0; };
  }, [client, source]);
  return <section className="av-reference" aria-label="Reference image">
    {images.length > 0 && <select aria-label="Approved reference image"
      value={choice && "assetId" in choice && source ? choice.assetId : ""}
      onChange={e => choose(images.find(image => image.pin.assetId === e.target.value)?.pin)}>
      <option value="">Approved images…</option>
      {images.map(({ pin, name }) => <option key={pin.assetId} value={pin.assetId}>{name} · v{pin.revision}</option>)}
    </select>}
    <button type="button" onClick={() => picker.current?.click()}>Choose local image</button>
    <input ref={picker} hidden type="file" aria-label="Local PNG or JPEG" accept="image/png,image/jpeg" onChange={e => {
      const file = e.target.files?.[0];
      if (file) choose(file);
      e.target.value = "";
    }} />
    {choice && "name" in choice && <small>{choice.name}</small>}
    <small>Only the model appears in feedback captures.</small>
    {choice && (!source || error) && <small role="alert">{!source ? "This image is no longer approved." :
      "Choose a PNG or JPEG up to 16 MiB and 16 megapixels."}</small>}
    <canvas ref={canvas} width={0} height={0} hidden={!source || error} role="img" aria-label="Image for visual comparison" />
  </section>;
}
