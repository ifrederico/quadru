import type { MetaFunction } from "react-router";

import {
  MarketingShell,
  SOURCE_URL,
  SUPPORT_URL,
} from "../components/marketing";
import "../styles/marketing.css";

export const meta: MetaFunction = () => [
  { title: "Terms · Quadru" },
  {
    name: "description",
    content: "Terms of service for the Quadru Shopify app.",
  },
];

export default function Terms() {
  return (
    <MarketingShell>
      <main className="wrap">
        <article className="prose">
          <p className="eyebrow">Last updated 21 July 2026</p>
          <h1>Terms of service</h1>

          <p>
            These terms cover the hosted Quadru app, installed from the Shopify
            App Store and served from quadruapp.com. Installing the app means
            you accept them.
          </p>

          <h2>What the service does</h2>
          <p>
            Quadru displays a cached copy of your Square Item Library inside
            the Shopify admin, alongside your Shopify products. It changes
            either catalog only when you ask it to: exporting a Shopify
            product to Square, importing a Square item into Shopify as a
            draft, or archiving and deleting Square items from inside the
            app. It can also ask a third-party AI service to suggest a SKU from
            catalog patterns when you explicitly request one. It never edits or
            deletes existing Shopify products.
          </p>

          <h2>Your accounts</h2>
          <p>
            You need a Shopify store and a Square account, and you must be
            entitled to connect both. You are responsible for what happens under
            them. You may disconnect Square or uninstall the app at any time;
            see <a href="/privacy">Privacy</a> for what that deletes.
          </p>

          <h2>Acceptable use</h2>
          <p>
            Do not attempt to access another merchant&rsquo;s data, disrupt the
            service for others, or use it to breach your agreements with Shopify
            or Square. Access may be suspended if you do.
          </p>

          <h2>Accuracy of the catalog</h2>
          <p>
            Square is the source of truth for your item library. Quadru shows a
            cached copy that can be briefly out of date between refreshes, and
            Square or Shopify may be unavailable or return errors. Do not rely
            on Quadru as the sole basis for pricing, stock, or fulfilment
            decisions. AI-generated SKU suggestions may be incorrect or may
            become unavailable between generation and use; review and verify a
            suggestion before assigning it to a product.
          </p>

          <h2>Availability and warranty</h2>
          <p>
            The service is provided as is, without warranty of any kind, express
            or implied. There is no uptime commitment. It may change, be
            interrupted, or be discontinued.
          </p>

          <h2>Limitation of liability</h2>
          <p>
            To the fullest extent permitted by law, Quadru and its author are
            not liable for indirect, incidental, or consequential damages, or
            for lost profits, revenue, or data, arising from your use of the
            service. Total liability is limited to the amount you paid for the
            service in the twelve months before the claim.
          </p>

          <h2>Price</h2>
          <p>
            Any charge for the app is shown on its Shopify App Store listing
            before you install, and is billed by Shopify.
          </p>

          <h2>The source code</h2>
          <p>
            Quadru&rsquo;s source is published under the AGPL-3.0 licence at{" "}
            <a href={SOURCE_URL}>github.com/ifrederico/quadru</a>. That
            licence governs the code. These terms govern the hosted service,
            which is a separate app with its own credentials. Running your own
            instance is outside their scope.
          </p>

          <h2>Termination</h2>
          <p>
            Uninstall the app to end these terms. Access may be ended if the
            terms are breached or the service is discontinued.
          </p>

          <h2>Changes</h2>
          <p>
            Material changes will be reflected in the date at the top of this
            page. Continuing to use the app after a change means you accept it.
            Questions go to{" "}
            <a href={SUPPORT_URL}>GitHub issues</a>.
          </p>
        </article>
      </main>
    </MarketingShell>
  );
}
