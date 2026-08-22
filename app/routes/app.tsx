import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticateBeforeBilling } from "../shopify.server";
import { useShopifyNavigation } from "../hooks/useShopifyNavigation";

// Shopify's current app-nav contract uses rel="home"; the installed Polaris
// JSX declarations have not added that documented s-link attribute yet.
const HOME_LINK_ATTRIBUTES = { rel: "home" } as const;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticateBeforeBilling(request);

  return null;
};

export default function App() {
  useShopifyNavigation();

  return (
    <>
      <s-app-nav>
        <s-link href="/app" {...HOME_LINK_ATTRIBUTES}>
          Home
        </s-link>
        <s-link href="/app/catalog">Catalog</s-link>
        <s-link href="/app/square">Square Products</s-link>
        <s-link href="/app/rules">Rules</s-link>
        {/* Gift cards is shipped dark: the route exists and fails closed, but
            the entry stays hidden until the scope-append release turns the
            feature on. Restore the link in that release.
            <s-link href="/app/gift-cards">Gift cards</s-link> */}
        <s-link href="/app/analytics">Analytics</s-link>
        <s-link href="/app/settings">Settings</s-link>
      </s-app-nav>
      <Outlet />
    </>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
