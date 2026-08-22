// -----------------------------------------------------------------------
// The counter tool: move a Shopify web gift card's balance onto a physical
// Square card while the customer waits.
//
// The page is a straight line — find the card, scan the Square card, confirm,
// done — wrapped in THREE gates that all fail closed:
//
//   1. This app version does not include the gift-card scopes
//      (SHOPIFY_GIFT_CARD_SCOPES_RELEASED is computed, never configured). The
//      page still renders, and every action is disabled.
//   2. The scopes are released, but THIS shop still holds its old grant. The
//      merchant accepts the updated permissions from the Shopify admin.
//   3. Square is not connected, the connection is unhealthy, or it predates the
//      GIFTCARDS_* scopes. The merchant connects or reconnects Square once.
//
// The gates are computed in the loader for the banners AND re-computed in every
// action branch. A loader answer is a render-time fact, not authorization: a tab
// left open across a scope change would otherwise post an action the shop is no
// longer allowed to run. Each branch therefore authenticates and re-asks before
// it touches a provider, the same shape app.square.tsx uses per intent.
//
// Everything about money, state and recovery lives in the orchestrator
// (app/.server/gift-card-transfer.ts). This file only carries merchant input in
// and its answers out.
// -----------------------------------------------------------------------

import { useEffect, useRef, useState, type ComponentRef } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  useFetcher,
  useLoaderData,
  useRevalidator,
  useRouteError,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useAppBridge } from "@shopify/app-bridge-react";

import { authenticate } from "../shopify.server";
import {
  executeGiftCardTransfer,
  listAttentionTransfers,
  listRecentTransfers,
  resumeGiftCardTransfer,
  rollbackGiftCardTransfer,
  searchShopifyGiftCards,
  validateTransferPreconditions,
  type GiftCardTransferStatus,
  type GiftCardTransferView,
} from "../.server/gift-card-transfer";
import {
  SHOPIFY_GIFT_CARD_SCOPES,
  SHOPIFY_GIFT_CARD_SCOPES_RELEASED,
  getShopifyGrantedScopes,
  hasShopifyScopes,
  shopifyReauthorizeUrl,
} from "../.server/shopify/access-scopes";
import { getSquareConnection, hasSquareScopes } from "../.server/square/client";
import { SQUARE_GIFT_CARDS_SCOPES } from "../.server/square/oauth";
import type { AdminGraphqlClient } from "../.server/shopify-products";
import type { ShopifyGiftCard } from "../.server/shopify/gift-cards";
import {
  GIFT_CARD_ZERO_BALANCE_WARNING,
  RECONNECT_BEFORE_GIFT_CARD_TRANSFERS,
} from "../lib/constants";
import { formatMoney } from "../lib/format";
import { FooterHelp } from "../components/FooterHelp";

// The search field hints at this length; the orchestrator enforces it. A hint
// is a courtesy, and a courtesy is not a check.
const MIN_SEARCH_CHARACTERS = 4;

// What a blocked action says. Each one names the ONE thing the merchant does
// next, and nothing else.
const SCOPES_NOT_RELEASED_MESSAGE =
  "Gift card transfers are not available in this app version.";
const UPDATE_PERMISSIONS_MESSAGE =
  "Update the app's permissions to enable gift card transfers.";

/** Every gate, as the loader and each action branch answers them. */
interface TransferGates {
  scopesReleased: boolean;
  shopifyReady: boolean;
  squareConnected: boolean;
  connectionUnhealthy: boolean;
  squareReady: boolean;
}

/**
 * Answer every gate for one shop.
 *
 * Shopify first, and short-circuited: an app that is not released yet asks
 * Shopify nothing, because the answer cannot unlock anything.
 */
async function readTransferGates(
  shop: string,
  admin: AdminGraphqlClient,
): Promise<TransferGates> {
  const scopesReleased = SHOPIFY_GIFT_CARD_SCOPES_RELEASED;
  const shopifyReady =
    scopesReleased &&
    hasShopifyScopes(await getShopifyGrantedScopes(shop, admin), [
      ...SHOPIFY_GIFT_CARD_SCOPES,
    ]);

  // Two Square states, deliberately NOT one flag — the same split the Analytics
  // page makes. "No connection" and "Square rejected our credentials" need
  // opposite instructions: connect versus reconnect.
  const connection = await getSquareConnection(shop);
  const squareReady =
    connection !== null &&
    !connection.authFailedAt &&
    hasSquareScopes(connection.scopes, [...SQUARE_GIFT_CARDS_SCOPES]);

  return {
    scopesReleased,
    shopifyReady,
    squareConnected: connection !== null,
    connectionUnhealthy: Boolean(connection?.authFailedAt),
    squareReady,
  };
}

/** The one sentence a closed gate shows, or null when every gate is open. */
function gateBlockMessage(gates: TransferGates): string | null {
  if (!gates.scopesReleased) return SCOPES_NOT_RELEASED_MESSAGE;
  if (!gates.shopifyReady) return UPDATE_PERMISSIONS_MESSAGE;
  if (!gates.squareReady) return RECONNECT_BEFORE_GIFT_CARD_TRANSFERS;
  return null;
}

// This loader reads the local DB plus the shop's own scope grant. It makes no
// gift-card provider call: searching, validating and transferring all happen
// from the action, where the merchant asked for them.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;

  const gates = await readTransferGates(shop, admin);
  const [attention, recent] = await Promise.all([
    listAttentionTransfers(shop),
    listRecentTransfers(shop),
  ]);

  return {
    ...gates,
    transfersEnabled: gates.shopifyReady && gates.squareReady,
    // Where "update the app's permissions" goes. Managed installation shows the
    // updated permission request when the app opens FROM the admin, so this is
    // a destination rather than an instruction.
    reauthorizeUrl: shopifyReauthorizeUrl(shop),
    attention,
    recent,
  };
};

/** A branch that refused before it did any work. The merchant reads `message`;
 *  no provider was called and no row was written. */
interface BlockedAction {
  blocked: true;
  message: string;
}

/**
 * Authenticate this request, then re-answer every gate.
 *
 * Every action branch runs this BEFORE it reads a provider. The loader's answer
 * belongs to the render that produced the page, and a page can sit open across
 * a revoked Square connection or a scope change — so authorization is asked
 * again here, per action, and a closed gate returns instead of throwing (a
 * thrown Response would replace the whole embedded app with an error page).
 */
async function openTransferGate(
  request: Request,
): Promise<
  | { ok: true; admin: AdminGraphqlClient; shop: string }
  | { ok: false; blocked: BlockedAction }
> {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const gates = await readTransferGates(shop, admin);
  const message = gateBlockMessage(gates);
  if (message) {
    return { ok: false, blocked: { blocked: true as const, message } };
  }
  return { ok: true, admin, shop };
}

export const action = async (args: ActionFunctionArgs) => {
  const formData = await args.request.formData();
  const intent = formData.get("intent");
  const field = (name: string) => String(formData.get(name) ?? "").trim();

  if (intent === "search-cards") {
    const gate = await openTransferGate(args.request);
    if (!gate.ok) return gate.blocked;
    return {
      search: await searchShopifyGiftCards(
        gate.admin,
        gate.shop,
        field("lastCharacters"),
      ),
    };
  }

  if (intent === "validate-square-card") {
    const gate = await openTransferGate(args.request);
    if (!gate.ok) return gate.blocked;
    return {
      validation: await validateTransferPreconditions(gate.admin, gate.shop, {
        giftCardId: field("giftCardId"),
        gan: field("gan"),
      }),
    };
  }

  if (intent === "execute-transfer") {
    const gate = await openTransferGate(args.request);
    if (!gate.ok) return gate.blocked;
    return {
      transfer: await executeGiftCardTransfer(gate.admin, gate.shop, {
        giftCardId: field("giftCardId"),
        gan: field("gan"),
        clientToken: field("clientToken"),
      }),
    };
  }

  if (intent === "resume-transfer") {
    const gate = await openTransferGate(args.request);
    if (!gate.ok) return gate.blocked;
    return {
      transfer: await resumeGiftCardTransfer(
        gate.admin,
        gate.shop,
        field("transferId"),
      ),
    };
  }

  if (intent === "rollback-transfer") {
    const gate = await openTransferGate(args.request);
    if (!gate.ok) return gate.blocked;
    return {
      transfer: await rollbackGiftCardTransfer(
        gate.admin,
        gate.shop,
        field("transferId"),
      ),
    };
  }

  return { ok: false as const };
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

type LoaderData = Awaited<ReturnType<typeof loader>>;
type ActionData = Awaited<ReturnType<typeof action>>;

// -----------------------------------------------------------------------
// Rendering helpers
// -----------------------------------------------------------------------

/** One badge per transfer status. PENDING and DEBITED are the same story to
 *  staff — the transfer is still running — so they read the same. */
const STATUS_BADGES: Record<
  GiftCardTransferStatus,
  { tone: "success" | "critical" | "caution"; label: string }
> = {
  PENDING: { tone: "caution", label: "Running" },
  DEBITED: { tone: "caution", label: "Running" },
  COMPLETED: { tone: "success", label: "Complete" },
  FAILED: { tone: "critical", label: "Failed" },
  ROLLED_BACK: { tone: "critical", label: "Rolled back" },
  NEEDS_ATTENTION: { tone: "critical", label: "Needs attention" },
};

function StatusBadge({ status }: { status: GiftCardTransferStatus }) {
  const badge = STATUS_BADGES[status] ?? {
    tone: "caution" as const,
    label: status,
  };
  return <s-badge tone={badge.tone}>{badge.label}</s-badge>;
}

/** A date the server and the browser agree on. The locale and the time zone are
 *  pinned, because a value that reads differently on each side hydrates as a
 *  mismatch. */
function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function transferAmount(transfer: GiftCardTransferView): string {
  return formatMoney(transfer.amountMinor, transfer.currencyCode) ?? "—";
}

function searchResultOf(data: ActionData | undefined) {
  return data && "search" in data ? data.search : null;
}

function validationOf(data: ActionData | undefined) {
  return data && "validation" in data ? data.validation : null;
}

function transferResultOf(data: ActionData | undefined) {
  return data && "transfer" in data ? data.transfer : null;
}

function blockedMessageOf(data: ActionData | undefined): string | null {
  return data && "blocked" in data ? data.message : null;
}

// -----------------------------------------------------------------------

export default function GiftCards() {
  const data = useLoaderData<LoaderData>();
  const shopifyBridge = useAppBridge();
  const revalidator = useRevalidator();

  // One fetcher per concern, so a search answer can never be mistaken for a
  // transfer answer.
  const searchFetcher = useFetcher<ActionData>();
  const validateFetcher = useFetcher<ActionData>();
  const executeFetcher = useFetcher<ActionData>();
  const attentionFetcher = useFetcher<ActionData>();

  const [selected, setSelected] = useState<ShopifyGiftCard | null>(null);
  const [gan, setGan] = useState("");
  const [done, setDone] = useState<GiftCardTransferView | null>(null);

  const searchBusy = searchFetcher.state !== "idle";
  const validateBusy = validateFetcher.state !== "idle";
  const executeBusy = executeFetcher.state !== "idle";
  const attentionBusy = attentionFetcher.state !== "idle";

  const enabled = data.transfersEnabled;
  const searchResult = searchResultOf(searchFetcher.data);
  const validation = validationOf(validateFetcher.data);
  const transferResult = transferResultOf(executeFetcher.data);
  const attentionResult = transferResultOf(attentionFetcher.data);
  const blocked =
    blockedMessageOf(searchFetcher.data) ??
    blockedMessageOf(validateFetcher.data) ??
    blockedMessageOf(executeFetcher.data) ??
    blockedMessageOf(attentionFetcher.data);

  // The confirm step is DERIVED from the validation answer, never copied into
  // state: it must show the card the SERVER just read, and it must send back
  // the clientToken that server minted. Every path that leaves the step
  // (Select, Cancel, a finished transfer) resets this fetcher, so a stale
  // answer cannot re-open it.
  const confirm = validation?.ok ? validation : null;

  // A scanner types the digits and then presses Enter for you. The field takes
  // focus through a ref rather than an attribute, because the Polaris element
  // exposes no autofocus prop.
  const ganFieldRef = useRef<ComponentRef<"s-text-field">>(null);
  useEffect(() => {
    if (selected && !confirm) ganFieldRef.current?.focus();
  }, [selected, confirm]);

  // A completed transfer clears the counter for the next customer, and the
  // loader refetch brings the new row into Recent transfers. The ref keeps one
  // answer from toasting twice: the revalidation re-renders this component with
  // the same fetcher data.
  const handledTransferRef = useRef<unknown>(null);
  useEffect(() => {
    const answer = executeFetcher.data;
    if (executeBusy || !answer || handledTransferRef.current === answer) return;
    handledTransferRef.current = answer;
    const result = transferResultOf(answer);
    if (!result?.ok || !result.transfer) return;
    shopifyBridge.toast.show("Transfer complete");
    setDone(result.transfer);
    setSelected(null);
    setGan("");
    validateFetcher.reset();
    revalidator.revalidate();
  }, [
    executeBusy,
    executeFetcher.data,
    validateFetcher,
    shopifyBridge,
    revalidator,
  ]);

  // Resume and Roll back change a row's status, so the lists behind them are
  // stale the moment either answers.
  const handledAttentionRef = useRef<unknown>(null);
  useEffect(() => {
    const answer = attentionFetcher.data;
    if (attentionBusy || !answer || handledAttentionRef.current === answer) {
      return;
    }
    handledAttentionRef.current = answer;
    const result = transferResultOf(answer);
    if (!result) return;
    shopifyBridge.toast.show(result.message, { isError: !result.ok });
    revalidator.revalidate();
  }, [attentionBusy, attentionFetcher.data, shopifyBridge, revalidator]);

  const startOver = () => {
    setSelected(null);
    setGan("");
    validateFetcher.reset();
  };

  /** Which attention row this fetcher is working on, so only that row's
   *  buttons go quiet. */
  const busyTransferId = attentionBusy
    ? (attentionFetcher.formData?.get("transferId") ?? null)
    : null;

  return (
    <s-page heading="Gift cards">
      {/* Gate banners, in priority order. A shop can fail more than one gate at
          once, and only the FIRST thing it can act on is worth saying. */}
      {!data.scopesReleased && (
        <s-banner
          tone="info"
          heading="Gift card transfers are not available in this app version"
        >
          <s-paragraph>
            Install a released Quadru version that includes gift card
            permissions.
          </s-paragraph>
        </s-banner>
      )}
      {data.scopesReleased && !data.shopifyReady && (
        <s-banner
          tone="warning"
          heading="Gift card transfers need one more permission"
        >
          <s-paragraph>
            {UPDATE_PERMISSIONS_MESSAGE} Open Quadru from the Shopify admin and
            accept the updated permissions.
          </s-paragraph>
          {/* target="_top" because admin.shopify.com refuses to be framed. */}
          <s-paragraph>
            <s-link href={data.reauthorizeUrl} target="_top">
              Update permissions
            </s-link>
          </s-paragraph>
        </s-banner>
      )}
      {!data.squareConnected && (
        <s-banner tone="info" heading="Square is not connected">
          <s-paragraph>
            <s-link href="/app">Connect Square</s-link> to load balances onto
            physical Square cards.
          </s-paragraph>
        </s-banner>
      )}
      {data.squareConnected && !data.squareReady && (
        <s-banner
          tone="warning"
          heading={
            data.connectionUnhealthy
              ? "Square connection needs attention"
              : "Square needs one more permission"
          }
        >
          <s-paragraph>
            {data.connectionUnhealthy
              ? "Square rejected the current connection."
              : RECONNECT_BEFORE_GIFT_CARD_TRANSFERS}{" "}
            <s-link href="/app">Reconnect Square</s-link> once and this page
            unlocks.
          </s-paragraph>
        </s-banner>
      )}
      {blocked && (
        <s-banner tone="critical" heading="This action is blocked">
          <s-paragraph>{blocked}</s-paragraph>
        </s-banner>
      )}

      {/* Stuck transfers outrank everything else on this page: money is on
          neither card, or on both, until a human decides. */}
      {data.attention.length > 0 && (
        <s-banner tone="critical" heading="These transfers need attention">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Check both cards, then resume the transfer or roll it back.
            </s-paragraph>
            {data.attention.map((transfer) => (
              <s-stack key={transfer.id} direction="block" gap="small-500">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text>{transfer.shopifyMaskedCode}</s-text>
                  <s-text>{transferAmount(transfer)}</s-text>
                  <StatusBadge status={transfer.status} />
                </s-stack>
                {transfer.error && (
                  <s-text color="subdued">{transfer.error}</s-text>
                )}
                <s-stack direction="inline" gap="small-200">
                  <s-button
                    variant="secondary"
                    disabled={!enabled || busyTransferId === transfer.id}
                    loading={busyTransferId === transfer.id}
                    onClick={() =>
                      attentionFetcher.submit(
                        { intent: "resume-transfer", transferId: transfer.id },
                        { method: "post" },
                      )
                    }
                  >
                    Resume
                  </s-button>
                  {transfer.status !== "PENDING" && (
                    <s-button
                      variant="secondary"
                      tone="critical"
                      disabled={!enabled || busyTransferId === transfer.id}
                      onClick={() =>
                        attentionFetcher.submit(
                          {
                            intent: "rollback-transfer",
                            transferId: transfer.id,
                          },
                          { method: "post" },
                        )
                      }
                    >
                      Roll back
                    </s-button>
                  )}
                </s-stack>
              </s-stack>
            ))}
          </s-stack>
        </s-banner>
      )}
      {attentionResult && !attentionResult.ok && (
        <s-banner tone="critical">
          <s-paragraph>{attentionResult.message}</s-paragraph>
        </s-banner>
      )}

      {/* The receipt for the last transfer: the amount, and the last 4 of each
          card, so staff can read it back to the customer. */}
      {done && (
        <s-banner tone="success" heading="Transfer complete">
          <s-paragraph>
            {transferAmount(done)} moved from the Shopify card ending{" "}
            {done.shopifyLastCharacters} to the Square card ending{" "}
            {done.squareGanLast4 ?? "—"}.
          </s-paragraph>
          <s-paragraph>{GIFT_CARD_ZERO_BALANCE_WARNING}</s-paragraph>
        </s-banner>
      )}
      {transferResult && !transferResult.ok && (
        <s-banner tone="critical" heading="The transfer did not finish">
          <s-paragraph>{transferResult.message}</s-paragraph>
        </s-banner>
      )}
      {/* A refused pair reads with the other action answers, not beside the
          field: the merchant reaches this page's top after every step. */}
      {validation && !validation.ok && (
        <s-banner tone="critical" heading="This pair cannot transfer">
          <s-paragraph>{validation.message}</s-paragraph>
        </s-banner>
      )}

      <s-section heading="Find the customer's gift card">
        <s-stack direction="block" gap="base">
          <searchFetcher.Form method="post">
            <input type="hidden" name="intent" value="search-cards" />
            <s-stack direction="block" gap="small-200">
              <s-text-field
                label="Last characters of the code"
                name="lastCharacters"
                placeholder="3f4c"
                details={`Enter at least ${MIN_SEARCH_CHARACTERS} characters.`}
                disabled={!enabled}
              />
              <s-box>
                <s-button
                  type="submit"
                  variant="primary"
                  disabled={!enabled || searchBusy}
                  loading={searchBusy}
                >
                  Search
                </s-button>
              </s-box>
            </s-stack>
          </searchFetcher.Form>

          {searchResult && !searchResult.ok && (
            <s-banner tone="critical">
              <s-paragraph>{searchResult.message}</s-paragraph>
            </s-banner>
          )}
          {searchResult?.ok && searchResult.cards.length === 0 && (
            <s-text color="subdued">
              No gift card matches those characters.
            </s-text>
          )}
          {searchResult?.ok && searchResult.cards.length > 0 && (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Code</s-table-header>
                <s-table-header listSlot="inline">Status</s-table-header>
                <s-table-header listSlot="labeled" format="numeric">
                  Balance
                </s-table-header>
                <s-table-header listSlot="labeled">Created</s-table-header>
                <s-table-header listSlot="labeled">Action</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {searchResult.cards.map((card) => (
                  <s-table-row key={card.id}>
                    <s-table-cell>{card.maskedCode}</s-table-cell>
                    <s-table-cell>
                      <s-badge tone={card.enabled ? "success" : "critical"}>
                        {card.enabled ? "Active" : "Disabled"}
                      </s-badge>
                    </s-table-cell>
                    <s-table-cell>
                      {formatMoney(card.balanceMinor, card.currencyCode) ?? "—"}
                    </s-table-cell>
                    <s-table-cell>{formatDay(card.createdAt)}</s-table-cell>
                    <s-table-cell>
                      <s-button
                        variant="secondary"
                        disabled={!enabled}
                        onClick={() => {
                          setSelected(card);
                          setDone(null);
                          setGan("");
                          validateFetcher.reset();
                        }}
                      >
                        Select
                      </s-button>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-stack>
      </s-section>

      {selected && !confirm && (
        <s-section heading="Scan the Square card">
          <s-stack direction="block" gap="base">
            <s-text>
              {selected.maskedCode} holds{" "}
              {formatMoney(selected.balanceMinor, selected.currencyCode) ?? "—"}
              .
            </s-text>
            {/* A form, because a scanner ends its keystrokes with Enter. */}
            <validateFetcher.Form method="post">
              <input type="hidden" name="intent" value="validate-square-card" />
              <input type="hidden" name="giftCardId" value={selected.id} />
              <s-stack direction="block" gap="small-200">
                <s-text-field
                  ref={ganFieldRef}
                  label="Square gift card number"
                  name="gan"
                  value={gan}
                  placeholder="Scan the card"
                  disabled={!enabled}
                  onInput={(event) => setGan(event.currentTarget.value)}
                />
                <s-stack direction="inline" gap="small-200">
                  <s-button
                    type="submit"
                    variant="primary"
                    disabled={!enabled || validateBusy}
                    loading={validateBusy}
                  >
                    Check the card
                  </s-button>
                  <s-button variant="tertiary" onClick={startOver}>
                    Cancel
                  </s-button>
                </s-stack>
              </s-stack>
            </validateFetcher.Form>
          </s-stack>
        </s-section>
      )}

      {confirm && (
        <s-section heading="Confirm the transfer">
          <s-stack direction="block" gap="base">
            <s-text>
              {confirm.card.maskedCode}{" "}
              {formatMoney(
                confirm.card.balanceMinor,
                confirm.card.currencyCode,
              ) ?? "—"}{" "}
              → Square card ending {confirm.ganLast4}
            </s-text>
            <s-banner tone="warning">
              <s-paragraph>{GIFT_CARD_ZERO_BALANCE_WARNING}</s-paragraph>
            </s-banner>
            <s-stack direction="inline" gap="small-200">
              <s-button
                variant="primary"
                disabled={!enabled || executeBusy}
                loading={executeBusy}
                onClick={() =>
                  executeFetcher.submit(
                    {
                      intent: "execute-transfer",
                      giftCardId: confirm.card.id,
                      gan,
                      clientToken: confirm.clientToken,
                    },
                    { method: "post" },
                  )
                }
              >
                Transfer
              </s-button>
              <s-button
                variant="tertiary"
                disabled={executeBusy}
                onClick={startOver}
              >
                Cancel
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
      )}

      <s-section heading="Recent transfers">
        {data.recent.length === 0 ? (
          <s-text color="subdued">No transfers yet.</s-text>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Shopify card</s-table-header>
              <s-table-header listSlot="labeled">Square card</s-table-header>
              <s-table-header listSlot="labeled" format="numeric">
                Amount
              </s-table-header>
              <s-table-header listSlot="inline">Status</s-table-header>
              <s-table-header listSlot="labeled">Created</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.recent.map((transfer) => (
                <s-table-row key={transfer.id}>
                  <s-table-cell>{transfer.shopifyMaskedCode}</s-table-cell>
                  <s-table-cell>
                    {transfer.squareGanLast4
                      ? `Ending ${transfer.squareGanLast4}`
                      : "—"}
                  </s-table-cell>
                  <s-table-cell>{transferAmount(transfer)}</s-table-cell>
                  <s-table-cell>
                    <StatusBadge status={transfer.status} />
                  </s-table-cell>
                  <s-table-cell>{formatDay(transfer.createdAt)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <FooterHelp />
    </s-page>
  );
}
