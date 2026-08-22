import { Fragment, useRef, useState, type ReactNode } from "react";
import { SaveBar } from "@shopify/app-bridge-react";

import {
  MAX_RULE_CONDITIONS,
  MAX_RULE_NOTES_LENGTH,
  type RuleCondition,
  type RuleConditionField,
  type RuleConditionOperator,
  type RulePlatform,
} from "../lib/rules";
import { FooterHelp } from "./FooterHelp";

const FIELD_OPTIONS: Array<{ value: RuleConditionField; label: string }> = [
  { value: "sku", label: "SKU" },
  { value: "title", label: "Title" },
  { value: "variant_title", label: "Variant" },
];

const OPERATOR_OPTIONS: Array<{ value: RuleConditionOperator; label: string }> =
  [
    { value: "is", label: "is" },
    { value: "starts_with", label: "starts with" },
    { value: "contains", label: "contains" },
  ];

function emptyCondition(): RuleCondition {
  return { field: "sku", operator: "is", value: "" };
}

export interface RuleFormValues {
  platform: RulePlatform;
  conditions: RuleCondition[];
  notes: string;
}

type EditableCondition = RuleCondition & { rowId: number };

/** The full create/edit rule page: both routes render this and own only
 *  their loader/action wiring. */
export function RulePageForm({
  heading,
  initial,
  busy,
  error,
  onSave,
  saveBarHidden = false,
  children,
}: {
  heading: string;
  initial: RuleFormValues;
  busy: boolean;
  error: string | null;
  onSave: (values: RuleFormValues) => void;
  /** Set true while an action that leaves this page runs. An open save
   *  bar blocks all navigation, including redirects. Closing the bar
   *  lets the redirect leave the page. */
  saveBarHidden?: boolean;
  children?: ReactNode;
}) {
  const [platform, setPlatform] = useState<RulePlatform>(initial.platform);
  const nextRowId = useRef(initial.conditions.length);
  const [rows, setRows] = useState<EditableCondition[]>(() =>
    initial.conditions.map((condition, rowId) => ({ ...condition, rowId })),
  );
  const [notes, setNotes] = useState(initial.notes);

  const cleanedRows = rows
    .map((row) => ({
      field: row.field,
      operator: row.operator,
      value: row.value.trim(),
    }))
    .filter((row) => row.value.length > 0);
  const initialRows = initial.conditions.map((row) => ({
    ...row,
    value: row.value.trim(),
  }));
  const hasChanges =
    platform !== initial.platform ||
    notes.trim() !== initial.notes.trim() ||
    JSON.stringify(cleanedRows) !== JSON.stringify(initialRows);
  const canSave = cleanedRows.length > 0 && hasChanges;

  const updateRow = (index: number, patch: Partial<RuleCondition>) => {
    setRows((current) =>
      current.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    );
  };

  const removeRow = (index: number) => {
    setRows((current) => current.filter((_, i) => i !== index));
  };

  const addRow = () => {
    setRows((current) =>
      current.length >= MAX_RULE_CONDITIONS
        ? current
        : [...current, { ...emptyCondition(), rowId: nextRowId.current++ }],
    );
  };

  const handleSave = () => {
    onSave({ platform, conditions: cleanedRows, notes });
  };

  const handleDiscard = () => {
    setPlatform(initial.platform);
    setRows(
      initial.conditions.map((condition) => ({
        ...condition,
        rowId: nextRowId.current++,
      })),
    );
    setNotes(initial.notes);
  };

  return (
    <s-page heading={heading}>
      <SaveBar open={hasChanges && !saveBarHidden} discardConfirmation>
        <button
          variant="primary"
          disabled={busy || !canSave}
          loading={busy}
          onClick={handleSave}
        >
          Save
        </button>
        <button disabled={busy} onClick={handleDiscard}>
          Discard
        </button>
      </SaveBar>
      <s-link
        slot="breadcrumb-actions"
        href="/app/rules"
        accessibilityLabel="Back to rules"
      >
        Rules
      </s-link>
      <s-button
        slot="primary-action"
        variant="primary"
        disabled={!canSave ? true : undefined}
        loading={busy ? true : undefined}
        onClick={handleSave}
      >
        Save rule
      </s-button>

      {error && (
        <s-section>
          <s-banner tone="critical">
            <s-paragraph>{error}</s-paragraph>
          </s-banner>
        </s-section>
      )}

      <s-section heading="Channel">
        <s-stack direction="block" gap="small-200">
          <s-paragraph color="subdued">
            Matching products or variants can live on this channel only.
          </s-paragraph>
          <s-choice-list
            label="Channel"
            labelAccessibilityVisibility="exclusive"
            name="platform"
            values={[platform]}
            onChange={(event) => {
              const next = event.currentTarget.values[0] as
                RulePlatform | undefined;
              if (next) setPlatform(next);
            }}
          >
            <s-choice value="SHOPIFY">Shopify</s-choice>
            <s-choice value="SQUARE">Square</s-choice>
          </s-choice-list>
        </s-stack>
      </s-section>

      <s-section heading="Conditions">
        <s-stack direction="block" gap="small-200">
          <s-paragraph color="subdued">
            Use Title for a whole product. Use SKU or Variant for a specific
            variant.
          </s-paragraph>

          {rows.map((row, index) => (
            <Fragment key={row.rowId}>
              {index > 0 && <s-divider />}
              <s-grid
                gridTemplateColumns="minmax(0, 1fr) auto"
                gap="small"
                alignItems="start"
              >
                <s-stack direction="block" gap="small-200">
                  <s-grid gridTemplateColumns="1fr 1fr" gap="small">
                    <s-select
                      label="Field"
                      labelAccessibilityVisibility="exclusive"
                      value={row.field}
                      onChange={(event) =>
                        updateRow(index, {
                          field: event.currentTarget
                            .value as RuleConditionField,
                        })
                      }
                    >
                      {FIELD_OPTIONS.map((option) => (
                        <s-option key={option.value} value={option.value}>
                          {option.label}
                        </s-option>
                      ))}
                    </s-select>
                    <s-select
                      label="Operator"
                      labelAccessibilityVisibility="exclusive"
                      value={row.operator}
                      onChange={(event) =>
                        updateRow(index, {
                          operator: event.currentTarget
                            .value as RuleConditionOperator,
                        })
                      }
                    >
                      {OPERATOR_OPTIONS.map((option) => (
                        <s-option key={option.value} value={option.value}>
                          {option.label}
                        </s-option>
                      ))}
                    </s-select>
                  </s-grid>
                  <s-text-field
                    label="Value"
                    labelAccessibilityVisibility="exclusive"
                    placeholder="Value"
                    value={row.value}
                    onInput={(event) =>
                      updateRow(index, { value: event.currentTarget.value })
                    }
                  />
                </s-stack>
                <s-button
                  variant="tertiary"
                  icon="delete"
                  accessibilityLabel="Remove condition"
                  disabled={busy ? true : undefined}
                  onClick={() => removeRow(index)}
                />
              </s-grid>
            </Fragment>
          ))}

          {rows.length === 0 && (
            <s-paragraph color="subdued">
              Add at least one condition to save this rule.
            </s-paragraph>
          )}

          {rows.length < MAX_RULE_CONDITIONS && (
            <s-grid gridTemplateColumns="max-content">
              <s-button
                variant="secondary"
                icon="plus"
                disabled={busy ? true : undefined}
                onClick={addRow}
              >
                Add condition
              </s-button>
            </s-grid>
          )}
        </s-stack>
      </s-section>

      {children}

      <s-section slot="aside" heading="Notes">
        <s-text-area
          label="Notes"
          labelAccessibilityVisibility="exclusive"
          placeholder="Add notes…"
          maxLength={MAX_RULE_NOTES_LENGTH}
          rows={4}
          value={notes}
          onInput={(event) => setNotes(event.currentTarget.value)}
        />
      </s-section>

      <FooterHelp />
    </s-page>
  );
}
