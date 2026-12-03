import { describe, expect, it, vi } from "vitest"
import { DEFAULT_SITE_URL, jsonLd, pageMetadata, site, siteOrigin } from "@/lib/site"

describe("site", () => {
  it("is PredictionMarketBot at an absolute https URL with no trailing slash", () => {
    expect(site.name).toBe("PredictionMarketBot")
    expect(site.url).toMatch(/^https:\/\/[^/]+$/)
    expect(DEFAULT_SITE_URL).toBe("https://predictionmarketbot.app")
  })

  it("takes its origin from SITE_URL, without trailing slashes, else the production address", () => {
    expect(siteOrigin("http://localhost:3003/")).toBe("http://localhost:3003")
    expect(siteOrigin("  https://example.test//  ")).toBe("https://example.test")
    expect(siteOrigin(undefined)).toBe(DEFAULT_SITE_URL)
    expect(siteOrigin("")).toBe(DEFAULT_SITE_URL)
  })

  it("reads SITE_URL when the module loads", async () => {
    vi.stubEnv("SITE_URL", "http://localhost:3003/")
    vi.resetModules()
    const fresh = await import("@/lib/site")
    expect(fresh.site.url).toBe("http://localhost:3003")
  })

  it("has a share image and keywords about prediction markets", () => {
    expect(site.ogImage.url).toBe("/opengraph-image")
    expect(site.keywords.some((k) => /kalshi/i.test(k))).toBe(true)
  })
})

describe("jsonLd", () => {
  it("escapes < so data can't close the script tag", () => {
    const { __html } = jsonLd({ headline: "</script><script>alert(1)</script>" })
    expect(__html).not.toContain("<")
    expect(JSON.parse(__html).headline).toBe("</script><script>alert(1)</script>")
  })
})

describe("pageMetadata", () => {
  it("builds a complete metadata block with the site's name and share image", () => {
    const meta = pageMetadata({ title: "Trades", description: "Every fill.", path: "/trades" })
    expect(meta.alternates).toEqual({ canonical: "/trades" })
    expect(meta.openGraph).toMatchObject({ siteName: "PredictionMarketBot", title: "Trades · PredictionMarketBot", images: [site.ogImage] })
    expect(meta.twitter.title).toBe("Trades · PredictionMarketBot")
  })
})
