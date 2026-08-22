import type { MetaFunction } from "react-router";

import { MarketingShell, SUPPORT_URL } from "../components/marketing";
import {
  DETAILED_RECORD_RETENTION_DAYS,
  NOT_STORED_CATEGORIES,
  RETAINED_DETAIL_DESCRIPTION,
  RETAINED_SAFETY_RECORDS_DESCRIPTION,
  STORED_DATA_CATEGORIES,
} from "../lib/data-practices";
import "../styles/marketing.css";

export const meta: MetaFunction = () => [
  { title: "Privacy · Quadru" },
  {
    name: "description",
    content: "What Quadru stores, what it doesn't, and how to have it deleted.",
  },
];

export default function Privacy() {
  return (
    <MarketingShell>
      <main className="wrap">
        <article className="prose">
          <p className="eyebrow">Last updated 28 July 2026</p>
          <h1>Privacy</h1>

          <p>
            Quadru is a Shopify app that puts your Square Item Library inside
            the Shopify admin, compares both catalogs, and moves items between
            them only when you ask it to. This page describes exactly what it
            keeps.
          </p>

          <h2>What Quadru stores</h2>
          <p>
            Quadru keeps a working copy of both catalogs so it can compare them.
            That copy is derived from the Shopify Admin API, the Square API, and
            the webhooks both platforms send, and it is stored in Quadru&rsquo;s
            own PostgreSQL database.
          </p>
          <ul>
            {STORED_DATA_CATEGORIES.map((category) => (
              <li key={category.id}>
                <strong>{category.summary}.</strong> {category.detail}
              </li>
            ))}
          </ul>

          <h2>What Quadru does not store</h2>
          <ul>
            {NOT_STORED_CATEGORIES.map((category) => (
              <li key={category.id}>
                <strong>{category.summary}.</strong> {category.detail}
              </li>
            ))}
          </ul>

          <h2>How long it is kept</h2>
          <p>
            The detailed operational records above (
            {RETAINED_DETAIL_DESCRIPTION}) are kept for{" "}
            {DETAILED_RECORD_RETENTION_DAYS} days. After that a scheduled sweep
            rolls each record into a per-day count of how many operations ran,
            how many succeeded or failed, and how long they took, then deletes
            the record itself. Those per-day counts carry no payload, token, or
            product detail, and they are kept for as long as the app is
            installed so the history stays readable.
          </p>
          <p>{RETAINED_SAFETY_RECORDS_DESCRIPTION}</p>
          <p>
            The catalog copies are not aged out on a timer, because they
            describe your catalog as it is now rather than what happened: the
            Shopify snapshot is replaced by each new crawl, and the Square cache
            and the SKU index are replaced by each refresh. All of it is deleted
            when you uninstall.
          </p>

          <h2>Access to Square</h2>
          <p>
            You connect Square through Square&rsquo;s own OAuth screen, and you
            see the permissions before granting them. Quadru reads your item
            library, inventory, orders used by Analytics, and gift-card state.
            It writes when you archive or delete an item, export a Shopify
            product to Square, enable inventory synchronization, or explicitly
            transfer a Shopify gift-card balance onto a physical Square card.
          </p>

          <h2>Access to Shopify</h2>
          <p>
            Quadru reads your products, inventory, and locations through the
            Admin API, and subscribes to Shopify&rsquo;s{" "}
            <code>products/update</code>, <code>products/delete</code>, and{" "}
            <code>inventory_levels/update</code> webhooks so its copy of your
            catalog stays current without re-crawling your whole store. It
            writes when it creates a draft product you explicitly import,
            updates linked inventory after you enable synchronization, or debits
            and—when a transfer must be rolled back—credits a Shopify gift card
            you explicitly transfer. It never edits the title, price, or content
            of an existing Shopify product, and it never deletes one.
          </p>

          <h2>Deleting your data</h2>
          <p>
            Uninstalling Quadru from your Shopify admin deletes everything
            above. The app revokes its Square token with Square, then removes
            your session, your settings and rules, the Square connection, the
            cached Square catalog, the Shopify catalog snapshot, the SKU index,
            the stored webhook payloads, the product and variant links, the
            inventory-operation records, gift-card transfer records, completed
            customer data-request cases, the background jobs, and both the
            refresh logs and the per-day counts. If Shopify has already sent an
            unresolved customer data request, Quadru retains its narrow case
            while the request remains open. Completion erases its order IDs and
            disclosure summary and keeps only request, status, and timing fields
            for audit. Shopify&rsquo;s <code>shop/redact</code> webhook, which
            arrives about 48 hours later, performs the same wipe again for a
            shop that has not reinstalled in the meantime.
          </p>
          <p>
            Disconnecting Square without uninstalling removes the Square
            connection and the cached Square catalog while leaving the app
            installed. Both are immediate, and neither keeps a backup copy.
            Gift-card transfer audit rows remain until uninstall; their
            encrypted Square card number is cleared as soon as the transfer
            completes, fails, or is rolled back.
          </p>
          <p>
            You can also open an issue on{" "}
            <a href={SUPPORT_URL}>GitHub</a> to request deletion or ask what is
            held for your shop.
          </p>

          <h2>Who else touches the data</h2>
          <p>
            Quadru runs on a single server rented from Vultr, behind Cloudflare,
            with a PostgreSQL database on the same infrastructure. It sends data
            to no analytics, advertising, or tracking service, and it sells data
            to no one.
          </p>
          <p>
            When you click <strong>Suggest a SKU</strong>, Quadru sends Alibaba
            Cloud Model Studio the product name, selected Shopify product type,
            variant, sales channel, optional notes, and a bounded set of SKU
            examples from your Shopify and Square catalogs. Alibaba returns the
            proposed SKU and explanation. Quadru does not save that request or
            response to its database. Alibaba states that Model Studio data is
            encrypted in transit and is not used for model training; see its{" "}
            <a href="https://www.alibabacloud.com/help/en/model-studio/privacy-notice">
              security and privacy notice
            </a>
            . No customer, order, or payment data is included in this request.
          </p>

          <h2>Changes</h2>
          <p>
            Material changes to this policy will be reflected in the date at the
            top of this page. Questions go to{" "}
            <a href={SUPPORT_URL}>GitHub issues</a>.
          </p>
        </article>
      </main>
    </MarketingShell>
  );
}
