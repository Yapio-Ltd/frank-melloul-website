import { Parser } from "htmlparser2";

export type LinkPreview = {
  title: string;
  description: string;
  image: string;
};

/** Parse attribute values once, including entities in image query strings. */
export function readPagePreview(html: string): LinkPreview {
  const meta = new Map<string, string>();
  let inTitle = false;
  let title = "";
  const parser = new Parser({
    onopentag(name, attributes) {
      if (name === "title" && !title) inTitle = true;
      if (name !== "meta") return;
      const key = (attributes.property || attributes.name)?.trim().toLowerCase();
      const content = attributes.content?.trim();
      if (key && content && !meta.has(key)) meta.set(key, content);
    },
    ontext(text) {
      if (inTitle) title += text;
    },
    onclosetag(name) {
      if (name === "title") inTitle = false;
    },
  });
  parser.end(html);
  return {
    title: meta.get("og:title") || meta.get("twitter:title") || title.trim(),
    description: meta.get("og:description") || meta.get("description") ||
      meta.get("twitter:description") || "",
    image: meta.get("og:image") || meta.get("twitter:image") || "",
  };
}

const CNEWS_CHANNEL = "x24vth";

function cnewsSlug(title: string) {
  return title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’/]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

type Episode = {
  "owner.id": string;
  "owner.verified": boolean;
  title: string;
  description?: string;
  thumbnail_720_url?: string;
};

/** Use the broadcast date in the slug, which can differ from the page publication date. */
export async function findCnewsPreview(page: URL): Promise<LinkPreview | null> {
  if (page.hostname !== "www.cnews.fr" && page.hostname !== "cnews.fr") return null;
  const slug = page.pathname.match(
    /^\/emission\/\d{4}-\d{2}-\d{2}\/([a-z0-9-]+-emission-du-\d{8})-\d+\/?$/
  )?.[1];
  if (!slug) return null;

  const search = new URL("https://api.dailymotion.com/user/" + CNEWS_CHANNEL + "/videos");
  search.searchParams.set("search", slug.replace(/-/g, " "));
  search.searchParams.set("fields", "title,description,owner.id,owner.verified,thumbnail_720_url");
  search.searchParams.set("limit", "50");
  const response = await fetch(search.href, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) return null;
  const result: { has_more: boolean; list: Episode[] } = await response.json();
  // Never guess between episodes or accept a partial result set.
  if (result.has_more !== false || !Array.isArray(result.list)) return null;
  const matches = result.list.filter((episode) =>
    episode["owner.id"] === CNEWS_CHANNEL &&
    episode["owner.verified"] === true &&
    typeof episode.title === "string" &&
    cnewsSlug(episode.title) === slug
  );
  if (matches.length !== 1 || !matches[0].thumbnail_720_url) return null;
  const image = new URL(matches[0].thumbnail_720_url);
  if (image.protocol !== "https:" || !image.hostname.endsWith(".dmcdn.net")) return null;

  const episode = matches[0];
  let description = "";
  new Parser({ ontext(text) { description += text; } }).end(episode.description || "");
  return { title: episode.title.trim(), description: description.trim(), image: image.href };
}
