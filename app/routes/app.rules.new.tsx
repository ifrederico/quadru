import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { redirect, useFetcher, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { clearComparisonContextCache } from "../.server/catalog-compare";
import { createPlatformRule } from "../.server/platform-rules";
import { RulePageForm } from "../components/RuleForm";
import { parseRuleForm } from "../lib/rules";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return null;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const parsed = parseRuleForm(await request.formData());
  if (!parsed.ok) {
    return { error: parsed.error };
  }

  const rule = await createPlatformRule(session.shop, {
    platform: parsed.platform,
    conditions: parsed.conditions,
    notes: parsed.notes,
  });
  clearComparisonContextCache(session.shop);
  // Land on the saved rule, like saving a new product lands on the product.
  return redirect(`/app/rules/${rule.id}?saved=1`);
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export default function NewRule() {
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const error =
    fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;

  return (
    <RulePageForm
      heading="New rule"
      // Starts empty: the merchant opts into their first condition with the
      // Add-condition button instead of facing a half-filled row.
      initial={{ platform: "SHOPIFY", conditions: [], notes: "" }}
      busy={busy}
      // This form starts empty, so it is always dirty by save time. A
      // successful save redirects to the saved rule. Close the save bar
      // during the save so the redirect can leave. A validation error
      // ends the submit and reopens the bar.
      saveBarHidden={busy}
      error={error}
      onSave={(values) =>
        fetcher.submit(
          {
            platform: values.platform,
            conditions: JSON.stringify(values.conditions),
            notes: values.notes,
          },
          { method: "post" },
        )
      }
    />
  );
}
