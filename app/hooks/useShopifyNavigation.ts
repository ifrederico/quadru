import { useEffect } from "react";
import { useNavigate } from "react-router";

/**
 * Preserves the one non-script behavior supplied by AppProvider's embedded
 * mode: Polaris app-nav links dispatch `shopify:navigate`, which React Router
 * must consume for client-side navigation.
 */
export function useShopifyNavigation(): void {
  const navigate = useNavigate();

  useEffect(() => {
    const handleNavigate = (event: Event) => {
      if (!(event.target instanceof HTMLElement)) return;
      const href = event.target.getAttribute("href");
      if (href) navigate(href);
    };

    document.addEventListener("shopify:navigate", handleNavigate);
    return () => {
      document.removeEventListener("shopify:navigate", handleNavigate);
    };
  }, [navigate]);
}
