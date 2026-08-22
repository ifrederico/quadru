import type { MetaFunction } from "react-router";

import { MarketingShell, SOURCE_URL } from "../components/marketing";
import "../styles/marketing.css";

export const meta: MetaFunction = () => [
  { title: "Changelog · Quadru" },
  {
    name: "description",
    content: "What has changed in Quadru, newest first.",
  },
];

export default function Changelog() {
  return (
    <MarketingShell>
      <main className="wrap">
        <article className="prose">
          <p className="eyebrow">Newest first</p>
          <h1>Changelog</h1>

          <h2>July 2026: Shopify is the default primary source</h2>
          <p>
            The primary source picker had three states: not set, Shopify, or
            Square. Not set blocked inventory sync until you opened Settings
            and chose one, which is a step almost everyone answered the same
            way.
          </p>
          <ul>
            <li>
              The picker now has two options, Shopify and Square, and every
              store starts on Shopify. Switch to Square whenever Square is
              where you count stock.
            </li>
            <li>
              Nothing else about sync changed. It is still off until you turn
              it on, still needs both locations mapped, and still needs you to
              review the exact counts a sync would change and confirm them.
              That review is what unlocks the switch, and it is run under
              whichever primary source is set at the time.
            </li>
            <li>
              Stores already syncing keep the primary source they were syncing
              under. Nothing reverses direction on its own.
            </li>
          </ul>

          <h2>July 2026: One Catalog page for products and inventory</h2>
          <p>
            The Inventory page merged into the Catalog page, so there is one
            place to compare your two platforms:
          </p>
          <ul>
            <li>
              The Catalog table can show an Inventory column with each
              variant&rsquo;s Shopify and Square counts side by side. Turn it
              on from the columns menu.
            </li>
            <li>
              The CSV export moved to the Catalog page&rsquo;s Export
              button. It can cover all variants, the current tab, or your
              current search.
            </li>
          </ul>

          <h2>July 2026: Inventory sync, with a source of truth you choose</h2>
          <p>Linked products can now keep their inventory counts in sync:</p>
          <ul>
            <li>
              Two-way inventory sync for linked products, off by default.
              You map one Square location and one Shopify location, choose
              which platform is the primary source for inventory, and turn it
              on. Nothing syncs before that.
            </li>
            <li>
              The primary source is your call. Pick Square and inventory counts
              in Square win, with inventory changes in Shopify sent back to
              Square. Pick Shopify and it is the reverse. Sync stays off until
              you turn it on either way.
            </li>
            <li>
              Changing a location or the source of truth always turns sync
              off until you deliberately turn it back on, and turning it on
              re-baselines every linked product from the side you chose.
            </li>
            <li>
              Sync moves inventory quantities only. It never creates, deletes,
              or edits products on either platform.
            </li>
          </ul>

          <h2>July 2026: Getting ready for the App Store</h2>
          <p>
            Quadru is being prepared for the Shopify App Store. Everything
            below is built and working:
          </p>
          <ul>
            <li>
              Your Square item library inside the Shopify admin, beside your
              Shopify products.
            </li>
            <li>
              Every item opens to its variations, prices, and inventory counts
              per Square location.
            </li>
            <li>
              The library refreshes automatically or only when you ask, with a
              durable log of what changed.
            </li>
            <li>
              A Catalog page matches the two catalogs by SKU and shows what
              is synced, what is out of sync on price or stock, and what
              exists on only one side.
            </li>
            <li>
              Move items between catalogs, one at a time and only when you
              ask: export a Shopify product to Square, import a Square item
              into Shopify as a draft, or archive and delete Square items.
              Nothing changes on either platform otherwise.
            </li>
          </ul>
          <p>
            Want to hear when it&rsquo;s live? Follow{" "}
            <a href={SOURCE_URL}>the GitHub repository</a>.
          </p>
        </article>
      </main>
    </MarketingShell>
  );
}
