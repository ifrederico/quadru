import type { CSSProperties } from "react";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { redirect, useLoaderData } from "react-router";

import { MarketingShell, SOURCE_URL, SUPPORT_URL } from "../../components/marketing";
import { appStoreUrl, isAppHost } from "../../.server/marketing";
import "../../styles/marketing.css";

export const meta: MetaFunction = () => [
  { title: "Quadru · Your Square Item Library, inside Shopify" },
  {
    name: "description",
    content:
      "Quadru brings your Square Item Library into the Shopify admin, side by side with your Shopify products.",
  },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);

  // Shopify opens the app at its root with shop and host params.
  if (url.searchParams.get("shop")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }

  // Installation must begin on a Shopify-owned surface, so the app hostname
  // never serves a landing page — it hands merchants to the App Store listing.
  // Until that listing is published there is nowhere to send them, so the
  // marketing page renders instead. Neither path offers a shop-domain field.
  const listing = appStoreUrl();
  if (listing && isAppHost(request)) {
    throw redirect(listing);
  }

  return { listing };
};

type Item = { name: string; qty: string };

/** Square's item library on the left, Shopify's products on the right. Rows
 *  present in both line up across the spine; the rest hang on one side. */
const ROWS: Array<{ square: Item | null; shopify: Item | null }> = [
  {
    square: { name: "Bai Hao Oolong", qty: "42" },
    shopify: { name: "Bai Hao Oolong", qty: "42" },
  },
  {
    square: { name: "Shan Lin Xi High Mountain", qty: "18" },
    shopify: { name: "Shan Lin Xi High Mountain", qty: "11" },
  },
  {
    square: { name: "Da Yu Ling 2600m", qty: "6" },
    shopify: null,
  },
  {
    square: { name: "Alishan Jin Xuan", qty: "24" },
    shopify: { name: "Alishan Jin Xuan", qty: "24" },
  },
  {
    square: { name: "Tasting Flight, in store", qty: "—" },
    shopify: null,
  },
  {
    square: null,
    shopify: { name: "Oolong Gift Set", qty: "9" },
  },
];

/** Outcome language only — what a merchant sees, never how the data moves.
 *  Mechanism details (OAuth, webhooks, tokens) live in /privacy, which has to
 *  describe them; marketing copy that volunteers them reads as an ongoing
 *  external-POS connection on the first screen of an App Store review. */
const FAQ = [
  {
    question: "Can Quadru change my items, prices, or counts?",
    answer:
      "Only when you ask, on either platform. You can export a Shopify product to Square, import a Square item into Shopify as a draft, or archive and delete Square items. Quadru never edits existing items, prices, or counts on its own.",
  },
  {
    question: "I sell from more than one location. Is that handled?",
    answer:
      "Yes. Every item opens to its variations, prices, and inventory counts broken down per Square location.",
  },
  {
    question: "How current is what I see?",
    answer:
      "Your item library stays current automatically, or only when you ask. Refresh by hand, read a durable log of what changed, or switch automatic updates off.",
  },
];

export default function Landing() {
  const { listing } = useLoaderData<typeof loader>();

  return (
    <MarketingShell>
      <main>
        <section className="hero">
          <div className="wrap hero-copy">
            <h1>Your Square catalog, right inside Shopify</h1>
            <p>
              Browse items, variations, prices, and per-location inventory
              from the Shopify admin, without switching tabs.
            </p>
            <div className="actions">
              {listing ? (
                <a className="cta" href={listing}>
                  View on the Shopify App Store
                </a>
              ) : (
                <>
                  <a className="cta" href={SUPPORT_URL}>
                    Get in touch
                  </a>
                  <span className="aside">
                    Coming soon to the Shopify App Store
                  </span>
                </>
              )}
            </div>
          </div>

          <figure className="wrap board-figure" id="demo">
            <div className="board">
              <div className="gutter-head" aria-hidden="true">
                <span>Square item library</span>
                <span className="spine" />
                <span>Shopify products</span>
              </div>

              {ROWS.map((row, index) => (
                <div
                  className="gutter-row"
                  key={row.square?.name ?? row.shopify?.name}
                  style={{ "--delay": `${index * 70}ms` } as CSSProperties}
                >
                  <Cell item={row.square} platform="square" />
                  <span className="spine" aria-hidden="true" />
                  <Cell item={row.shopify} platform="shopify" />
                </div>
              ))}
            </div>
            <figcaption>
              Your Square item library beside your Shopify products, matched
              in one table. Nothing changes on either platform unless you ask.
            </figcaption>
          </figure>
        </section>

        <section className="faq" id="faq">
          <div className="wrap faq-inner">
            <h2>FAQ</h2>
            <div className="faq-grid">
              {FAQ.map((entry) => (
                <div className="qa" key={entry.question}>
                  <h3>{entry.question}</h3>
                  <p>{entry.answer}</p>
                </div>
              ))}
              <div className="qa">
                <h3>Where do I get it?</h3>
                {listing ? (
                  <p>
                    Quadru is on the{" "}
                    <a href={listing}>Shopify App Store</a>. Install it from
                    the listing.
                  </p>
                ) : (
                  <p>
                    Quadru is coming to the Shopify App Store. Follow{" "}
                    <a href={SOURCE_URL}>the GitHub repository</a> to hear when
                    it&rsquo;s live.
                  </p>
                )}
              </div>
            </div>
          </div>
        </section>
      </main>
    </MarketingShell>
  );
}

function Cell({
  item,
  platform,
}: {
  item: Item | null;
  platform: "square" | "shopify";
}) {
  const side = platform === "shopify" ? " right" : "";

  if (!item) {
    return (
      <div className={`cell empty${side}`}>
        <span className="glyph absent" aria-hidden="true" />
        <span className="name">Not in this catalog</span>
      </div>
    );
  }

  return (
    <div className={`cell${side}`}>
      <span className={`glyph ${platform}`} aria-hidden="true" />
      <span className="name">{item.name}</span>
      <span className="qty">{item.qty}</span>
    </div>
  );
}
