import type { AdminGraphqlClient } from "../shopify-products";
import { runShopifyGraphqlRead } from "./call";

export interface ShopifyVariantForSquare {
  id: string;
  title: string;
  sku: string | null;
  price: string;
}

export interface ShopifyProductForSquare {
  id: string;
  title: string;
  description: string | null;
  productType: string;
  status: string;
  currencyCode: string;
  featuredImageUrl: string | null;
  variants: ShopifyVariantForSquare[];
}

interface ProductForSquareQueryResult {
  data?: {
    shop: { currencyCode: string };
    product: {
      id: string;
      title: string;
      description: string | null;
      productType: string;
      status: string;
      featuredMedia: {
        preview: { image: { url: string } | null } | null;
      } | null;
      variants: {
        nodes: ShopifyVariantForSquare[];
        pageInfo: { hasNextPage: boolean };
      };
    } | null;
  };
  errors?: Array<{ message: string }>;
}

const PRODUCT_FOR_SQUARE_QUERY = `#graphql
  query ProductForSquare($id: ID!) {
    shop {
      currencyCode
    }
    product(id: $id) {
      id
      title
      description
      productType
      status
      featuredMedia {
        preview {
          image {
            url(transform: { maxWidth: 1200, maxHeight: 1200 })
          }
        }
      }
      variants(first: 250) {
        nodes {
          id
          title
          sku
          price
        }
        pageInfo {
          hasNextPage
        }
      }
    }
  }
`;

function productGid(id: string): string {
  const trimmed = id.trim();
  if (/^\d+$/.test(trimmed)) return `gid://shopify/Product/${trimmed}`;
  return trimmed;
}

export async function getShopifyProductForSquare(
  admin: AdminGraphqlClient,
  productId: string,
): Promise<ShopifyProductForSquare> {
  // The merchant is waiting on the publish-to-Square action, so this reads on
  // the INTERACTIVE surface. Routing it through the shared policy (to-do.md
  // P2-9.3) gives it the throttle detection and per-attempt deadline the bare
  // admin.graphql call never had; a read cannot double-apply, so a THROTTLED or
  // transient failure is rescheduled and resent rather than failing the publish.
  const json = await runShopifyGraphqlRead<ProductForSquareQueryResult>({
    admin,
    query: PRODUCT_FOR_SQUARE_QUERY,
    variables: { id: productGid(productId) },
    operation: "productForSquare",
    surface: "INTERACTIVE",
    failureLabel: "Shopify product lookup",
  });
  if (json.errors?.length) {
    throw new Error(
      `Shopify product lookup failed: ${json.errors
        .map((error) => error.message)
        .join("; ")}`,
    );
  }

  const product = json.data?.product;
  if (!product) {
    throw new Response("Product not found", { status: 404 });
  }
  if (product.variants.pageInfo.hasNextPage) {
    throw new Response("Square items support up to 250 variations", {
      status: 422,
    });
  }

  return {
    id: product.id,
    title: product.title,
    description: product.description ?? null,
    productType: product.productType,
    status: product.status,
    currencyCode: json.data?.shop.currencyCode ?? "USD",
    featuredImageUrl: product.featuredMedia?.preview?.image?.url ?? null,
    variants: product.variants.nodes,
  };
}
