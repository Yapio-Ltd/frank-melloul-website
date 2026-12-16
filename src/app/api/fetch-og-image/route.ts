import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { isValidExternalUrl, normalizeExternalUrl } from "@/lib/externalUrl";
import { MAX_UPLOAD_BYTES } from "@/lib/imageOptimizer";
import { linkCover, suggestLinkTitle } from "@/lib/linkCover";
import { findCnewsPreview, readPagePreview, type LinkPreview } from "@/lib/linkPreview";

type HeaderProfile = Record<string, string>;

function buildHeaderProfiles(origin: string): HeaderProfile[] {
  return [
    {
      "User-Agent":
        "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      Accept: "text/html,application/xhtml+xml",
    },
    {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "fr-FR,fr;q=0.9",
      Referer: origin,
    },
  ];
}

async function fetchWithUaCascade(
  url: string,
  profiles: HeaderProfile[],
  signal: AbortSignal
): Promise<{ response: Response; headers: HeaderProfile } | { lastStatus: number }> {
  let lastStatus = 0;

  for (const headers of profiles) {
    if (signal.aborted) break;
    const response = await fetch(url, {
      headers,
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
    }).catch(() => null);
    if (!response) continue;

    if (response.ok) {
      return { response, headers };
    }

    lastStatus = response.status;
    await response.body?.cancel();
  }

  return { lastStatus };
}

function isYouTubeUrl(parsed: URL): boolean {
  const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
  return (
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtu.be" ||
    host.endsWith(".youtube.com")
  );
}

async function readBytes(response: Response, limit: number) {
  if (
    !response.ok || !response.body ||
    Number(response.headers.get("content-length")) > limit
  ) {
    await response.body?.cancel();
    return null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return size ? Buffer.concat(chunks, size) : null;
}

async function readImage(response: Response) {
  const bytes = await readBytes(response, MAX_UPLOAD_BYTES);
  if (!bytes) return null;

  // Some publishers return an HTML error page with status 200, even for image URLs.
  const image = sharp(bytes, { pages: 1, failOn: "error" });
  const { format, width, height } = await image.metadata();
  if (!width || !height || width < 2 || height < 2) return null;
  if (format === "heif") {
    const webp = await image.rotate().resize({ width: 1920, withoutEnlargement: true }).webp().toBuffer();
    return webp.length <= MAX_UPLOAD_BYTES ? { bytes: Buffer.from(webp), contentType: "image/webp" } : null;
  }
  if (!format || !["jpeg", "png", "webp", "gif"].includes(format)) return null;
  // Detect truncated files before showing success. Keep the original bytes for upload.
  await image.resize(1, 1).raw().toBuffer();
  return { bytes, contentType: "image/" + format };
}

// Keep the existing image-only API strict. The admin explicitly opts into suggested covers.
type Metadata = Pick<LinkPreview, "title" | "description">;
type ImageData = { bytes: Buffer<ArrayBuffer> | ArrayBuffer; contentType: string };

function previewResponse(
  image: ImageData, metadata: Metadata, page: URL, allowFallback: boolean, generated = false
) {
  const suggested = allowFallback && !metadata.title;
  const title = suggested ? suggestLinkTitle(page) : metadata.title;
  return new NextResponse(image.bytes, {
    headers: {
      "Content-Type": image.contentType,
      "Cache-Control": "no-store",
      "X-OG-Title": encodeURIComponent(Array.from(title).slice(0, 360).join("")),
      "X-OG-Description": encodeURIComponent(Array.from(metadata.description).slice(0, 800).join("")),
      "X-OG-Image-Source": generated ? "generated" : "publisher",
      "X-OG-Title-Source": suggested ? "url" : "publisher",
      "Access-Control-Expose-Headers": "X-OG-Title, X-OG-Description, X-OG-Title-Source, X-OG-Image-Source",
    },
  });
}

async function downloadImage(url: string, signal: AbortSignal, headers?: HeaderProfile) {
  if (!isValidExternalUrl(url) || signal.aborted) return null;
  return fetch(url, {
    headers,
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
  }).then(readImage).catch(() => null);
}

async function fetchYouTubeViaOEmbed(pageUrl: string, signal: AbortSignal) {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(pageUrl)}&format=json`;
  const res = await fetch(oembedUrl, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { title?: string; thumbnail_url?: string };
  const title = data.title?.trim() ?? "";
  const image = data.thumbnail_url ? await downloadImage(data.thumbnail_url.trim(), signal) : null;
  return { title, image };
}

export async function GET(request: NextRequest) {
  const url = normalizeExternalUrl(request.nextUrl.searchParams.get("url") ?? "");
  if (!isValidExternalUrl(url)) {
    return NextResponse.json({ error: "URL invalide" }, { status: 400 });
  }

  const parsed = new URL(url);
  const allowFallback = request.nextUrl.searchParams.get("fallback") === "1";
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(16000)]);
  const metadata = { title: "", description: "" };
  const respond = (image: ImageData) => previewResponse(image, metadata, parsed, allowFallback);
  if (isYouTubeUrl(parsed)) {
    const youtube = await fetchYouTubeViaOEmbed(url, signal).catch(() => null);
    if (youtube) {
      metadata.title = youtube.title;
      if (youtube.image) return respond(youtube.image);
    }
  }

  const page = await fetchWithUaCascade(url, buildHeaderProfiles(parsed.origin), signal);
  let error = "Impossible de charger la page.";
  let status = 502;
  if ("lastStatus" in page) {
    if (page.lastStatus) error = `Impossible de charger la page (${page.lastStatus})`;
  } else if (page.response.headers.get("content-type")?.startsWith("image/")) {
    const direct = await readImage(page.response).catch(() => null);
    if (direct) return respond(direct);
  } else {
    const html = await readBytes(page.response, 6 * 1024 * 1024).catch(() => null);
    if (html) {
      const base = page.response.url || url;
      const preview = readPagePreview(html.toString("utf8"), base);
      metadata.title ||= preview.title;
      metadata.description = preview.description;
      const tried = new Set<string>();
      for (const candidate of preview.images) {
        if (tried.size >= 4 || signal.aborted) break;
        let target: string;
        try {
          target = new URL(candidate, base).href;
        } catch {
          continue;
        }
        if (tried.has(target) || !isValidExternalUrl(target)) continue;
        tried.add(target);
        const image = await downloadImage(target, signal, page.headers);
        if (image) return respond(image);
      }
      error = tried.size ? "Impossible de télécharger l’image." : "Aucune image trouvée sur cette page.";
      status = tried.size ? 502 : 404;
    }
  }

  if (!signal.aborted) {
    const episode = await findCnewsPreview(parsed).catch(() => null);
    if (episode) {
      const image = await downloadImage(episode.image, signal);
      if (image) return previewResponse(image, episode, parsed, allowFallback);
    }
  }
  if (allowFallback && !request.signal.aborted) {
    const bytes = await linkCover(parsed).catch(() => null);
    if (bytes) return previewResponse({ bytes, contentType: "image/png" }, metadata, parsed, true, true);
  }
  return NextResponse.json({ error }, { status });
}
