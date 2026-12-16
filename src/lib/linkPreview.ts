import { Parser } from "htmlparser2";

export type LinkPreview = {
  title: string;
  description: string;
  image: string;
};

type JsonNode = Record<string, unknown>;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const values = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];
const isNode = (value: unknown): value is JsonNode =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function hasType(node: JsonNode, types: string[]) {
  return values(node["@type"]).some((type) =>
    types.includes(text(type).replace(/^https?:\/\/schema\.org\//i, ""))
  );
}

// Keep top-level entities and graph nodes only. Do not crawl publisher logos,
// related articles, navigation lists or arbitrary embedded application data.
function structuredNodes(script: string): JsonNode[] {
  try {
    const roots = values(JSON.parse(script)).filter(isNode);
    return roots.concat(roots.flatMap((node) => values(node["@graph"]).filter(isNode)));
  } catch {
    return [];
  }
}

function pageKey(value: unknown, base?: string) {
  const url = isNode(value) ? text(value.url) || text(value["@id"]) : text(value);
  if (!url || url.startsWith("#")) return "";
  try {
    const parsed = new URL(url, base);
    parsed.hash = "";
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (key.startsWith("utm_")) parsed.searchParams.delete(key);
    }
    return parsed.href.replace(/\/$/, "");
  } catch {
    return "";
  }
}

function structuredPreview(nodes: JsonNode[], canonical: string, pageUrl?: string) {
  if (!nodes.length) return { title: "", description: "", images: [] };
  const byId = new Map<string, JsonNode>();
  for (const node of nodes) {
    const id = text(node["@id"]);
    if (id) byId.set(id, node);
  }
  const resolve = (value: unknown) =>
    byId.get(isNode(value) ? text(value["@id"]) : text(value)) ?? value;
  const key = (node: JsonNode) =>
    pageKey(node.mainEntityOfPage, pageUrl) || pageKey(node, pageUrl);
  function select(candidates: JsonNode[], target: string) {
    const matching = target ? candidates.filter((node) => key(node) === target) : [];
    if (matching.length) return matching.length === 1 ? matching[0] : undefined;
    const possible = candidates.filter((node) => !target || !key(node));
    return possible.length === 1 ? possible[0] : undefined;
  }

  const target = pageKey(canonical, pageUrl) || pageKey(pageUrl);
  const page = select(nodes.filter((node) => hasType(node, ["WebPage"])), target);
  const entities = page?.mainEntity
    ? values(page.mainEntity).map(resolve).filter(isNode)
    : nodes;
  const primary = select(
    entities.filter((node) => hasType(node, ["Article", "NewsArticle", "VideoObject"])),
    target || (page && key(page)) || ""
  );

  let title = "";
  let description = "";
  const images: string[] = [];
  for (const node of [primary, page]) {
    if (!node) continue;
    title ||= text(node.headline) || text(node.name);
    description ||= text(node.description);
    for (const value of [node.primaryImageOfPage, node.image, node.thumbnailUrl]) {
      for (const item of values(value).map(resolve)) {
        if (isNode(item)) {
          if (!item["@type"] || hasType(item, ["ImageObject"])) {
            images.push(text(item.url), text(item.contentUrl));
          }
        } else if (!text(item).startsWith("#")) {
          images.push(text(item));
        }
      }
    }
  }
  return { title, description, images: images.filter(Boolean) };
}

// Some interstitials use HTTP 200 and include their own title or thumbnail.
function isChallenge(html: string, title: string) {
  return /^(?:just a moment|un instant)(?:\.{3}|…)$|^attention required! \| cloudflare$/i.test(title) ||
    /^(?:403 )?(?:access denied|forbidden|accès refusé|verify you are human)$/i.test(title) ||
    /window\._cf_chl_opt\s*=|id=["']cmsg["']>\s*Please enable JS and disable any ad blocker/i.test(html);
}

/** Preserve source order within each metadata family and decode HTML entities once. */
export function readPagePreview(html: string, pageUrl?: string): LinkPreview & { images: string[] } {
  const meta = new Map<string, string>();
  const og: string[] = [];
  const twitter: string[] = [];
  const linked: string[] = [];
  const nodes: JsonNode[] = [];
  let script: string | null = null;
  let canonical = "";
  let inTitle = false;
  let title = "";
  const parser = new Parser({
    onopentag(name, attributes) {
      if (name === "title" && !title) inTitle = true;
      if (name === "script" && !attributes.src &&
          attributes.type?.split(";")[0].trim().toLowerCase() === "application/ld+json") {
        script = "";
      }
      if (name === "link" && attributes.href?.trim()) {
        const rel = attributes.rel?.toLowerCase().split(/\s+/);
        if (rel?.includes("image_src")) linked.push(attributes.href.trim());
        if (rel?.includes("canonical")) canonical ||= attributes.href.trim();
      }
      if (name !== "meta") return;
      const key = (attributes.property || attributes.name)?.trim().toLowerCase();
      const content = attributes.content?.trim();
      if (!key || !content) return;
      if (!meta.has(key)) meta.set(key, content);
      if (["og:image", "og:image:url", "og:image:secure_url"].includes(key)) og.push(content);
      if (["twitter:image", "twitter:image:src"].includes(key)) twitter.push(content);
    },
    ontext(text) {
      if (inTitle) title += text;
      if (script !== null) script += text;
    },
    onclosetag(name) {
      if (name === "title") inTitle = false;
      if (name === "script" && script !== null) {
        for (const node of structuredNodes(script)) nodes.push(node);
        script = null;
      }
    },
  });
  parser.end(html);
  if (isChallenge(html, title.trim())) return { title: "", description: "", image: "", images: [] };
  const structured = structuredPreview(nodes, canonical || meta.get("og:url") || "", pageUrl);
  const images = Array.from(new Set([...og, ...twitter, ...linked, ...structured.images]));
  return {
    title: meta.get("og:title") || meta.get("twitter:title") || structured.title || title.trim(),
    description: meta.get("og:description") || meta.get("description") ||
      meta.get("twitter:description") || structured.description,
    image: images[0] || "",
    images,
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
