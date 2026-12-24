import type { Grab } from "../grab/grab.models.ts";

export const allSites = "all";

// file:// pages have an opaque "null" origin, so group them by scheme.
export const originOf = (url: string) => {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  return parsed.origin === "null" ? `${parsed.protocol}//` : parsed.origin;
};

export const siteLabel = (origin: string) => origin.replace(/^https?:\/\//, "");

/**
 * The site options and the grabs shown for `filter`. The active and chosen sites stay listed at
 * zero grabs, so the select never shows a site other than the one being filtered on.
 */
export const sites = (grabs: ReadonlyArray<Grab>, filter: string, activeOrigin: string | undefined) => {
  const byOrigin = Map.groupBy(grabs, (grab) => originOf(grab.page.url));
  const pinned = [activeOrigin, filter].filter((origin): origin is string => origin !== undefined && origin !== allSites);
  return {
    options: [...new Set([...pinned, ...byOrigin.keys()])].map((origin) => ({
      origin,
      count: byOrigin.get(origin)?.length ?? 0,
    })),
    visible: filter === allSites ? grabs : (byOrigin.get(filter) ?? []),
  };
};
