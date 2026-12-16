import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { isValidExternalUrl, normalizeExternalUrl } from "@/lib/externalUrl";
import { MAX_UPLOAD_BYTES } from "@/lib/imageOptimizer";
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
  profiles: HeaderProfile[]
): Promise<{ response: Response; headers: HeaderProfile } | { lastStatus: number }> {
  let lastStatus = 0;

  for (const headers of profiles) {
    const response = await fetch(url, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });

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

async function readImage(response: Response) {
  if (
    !response.ok || !response.body ||
    Number(response.headers.get("content-length")) > MAX_UPLOAD_BYTES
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
    if (size > MAX_UPLOAD_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  if (!size) return null;

  // Some publishers return an HTML error page with status 200, even for image URLs.
  const bytes = Buffer.concat(chunks, size);
  const image = sharp(bytes, { pages: 1, failOn: "error" });
  const { format } = await image.metadata();
  if (!format || !["jpeg", "png", "webp", "gif"].includes(format)) return null;
  // Detect truncated files before showing success. Keep the original bytes for upload.
  await image.resize(1, 1).raw().toBuffer();
  return { bytes, contentType: "image/" + format };
}

async function imageResponse(preview: LinkPreview, headers?: HeaderProfile) {
  if (!isValidExternalUrl(preview.image)) return null;
  const image = await fetch(preview.image, {
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  }).then(readImage).catch(() => null);
  if (!image) return null;

  return new NextResponse(image.bytes, {
    headers: {
      "Content-Type": image.contentType,
      "Cache-Control": "no-store",
      "X-OG-Title": encodeURIComponent(preview.title),
      "X-OG-Description": encodeURIComponent(preview.description),
      "Access-Control-Expose-Headers": "X-OG-Title, X-OG-Description",
    },
  });
}

async function fetchYouTubeViaOEmbed(pageUrl: string) {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(pageUrl)}&format=json`;
  const res = await fetch(oembedUrl, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { title?: string; thumbnail_url?: string };
  if (!data.thumbnail_url) return null;
  return imageResponse({
    title: data.title?.trim() ?? "",
    description: "",
    image: data.thumbnail_url.trim(),
  });
}

async function fetchPagePreview(url: string, origin: string) {
  const page = await fetchWithUaCascade(url, buildHeaderProfiles(origin));
  if ("lastStatus" in page) {
    return NextResponse.json(
      { error: `Impossible de charger la page (${page.lastStatus})` },
      { status: 502 }
    );
  }
  const preview = readPagePreview(await page.response.text());
  if (!preview.image) {
    return NextResponse.json(
      { error: "Aucune image OG trouvée sur cette page" },
      { status: 404 }
    );
  }

  preview.image = new URL(preview.image, page.response.url || url).href;
  const result = await imageResponse(preview, page.headers);
  return result ?? NextResponse.json(
    { error: "Impossible de télécharger l’image ou format non pris en charge." },
    { status: 502 }
  );
}

export async function GET(request: NextRequest) {
  const url = normalizeExternalUrl(request.nextUrl.searchParams.get("url") ?? "");
  if (!isValidExternalUrl(url)) {
    return NextResponse.json({ error: "URL invalide" }, { status: 400 });
  }

  const parsed = new URL(url);
  if (isYouTubeUrl(parsed)) {
    const youtube = await fetchYouTubeViaOEmbed(url).catch(() => null);
    if (youtube) return youtube;
  }

  const page = await fetchPagePreview(url, parsed.origin).catch(() =>
    NextResponse.json({ error: "Impossible de charger la page." }, { status: 502 })
  );
  if (page.ok) return page;

  const episode = await findCnewsPreview(parsed).catch(() => null);
  if (episode) {
    const result = await imageResponse(episode);
    if (result) return result;
  }
  return page;
}
