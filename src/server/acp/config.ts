import type * as acp from "@agentclientprotocol/sdk";
import type { AcpConfigChoice, AcpConfigOption } from "@/types/agent";

/**
 * Session config options as the sidebar sees them. ACP allows a select option to group its
 * choices; the groups are flattened here so clients only ever iterate one list, keeping the
 * group name on each choice for display.
 */
export function flattenConfigOptions(
  options: acp.SessionConfigOption[] | null | undefined,
  codex = false
): AcpConfigOption[] {
  if (!options) {
    return [];
  }
  return options.map((option) => {
    const base = {
      id: option.id,
      name: option.name,
      description: option.description ?? null,
      category: option.category ?? null,
    };
    if (option.type === "boolean") {
      return { ...base, type: "boolean", currentValue: option.currentValue };
    }
    return {
      ...base,
      type: "select",
      currentValue: option.currentValue,
      options: flattenChoices(
        codex && option.id === "model" && option.category === "model"
          ? removeCodexFallbackModel(option.options, option.currentValue)
          : option.options
      ),
    };
  });
}

/**
 * codex-acp prepends an echo of the configured model when its runtime catalog cannot find
 * the model. Keep currentValue for the UI, but only offer actual catalog entries.
 */
function removeCodexFallbackModel(
  choices: acp.SessionConfigSelectOptions,
  currentValue: string
): acp.SessionConfigSelectOptions {
  const first = choices[0];
  if (first && "value" in first && first.value === currentValue &&
      first.name === currentValue && first.description === null) {
    return choices.slice(1);
  }
  return choices;
}

function flattenChoices(choices: acp.SessionConfigSelectOptions): AcpConfigChoice[] {
  const flattened: AcpConfigChoice[] = [];
  for (const entry of choices) {
    if ("group" in entry) {
      for (const choice of entry.options) {
        flattened.push(toChoice(choice, entry.name));
      }
    } else {
      flattened.push(toChoice(entry, null));
    }
  }
  return flattened;
}

function toChoice(choice: acp.SessionConfigSelectOption, group: string | null): AcpConfigChoice {
  return {
    value: choice.value,
    name: choice.name,
    description: choice.description ?? null,
    group,
  };
}

export type ConfigOptionKind = "mode" | "model" | "effort";

const CATEGORY_BY_KIND: Record<ConfigOptionKind, string> = {
  mode: "mode",
  model: "model",
  effort: "thought_level",
};

/** Ids adapters use when they do not tag the option with the reserved category. */
const FALLBACK_IDS_BY_KIND: Record<ConfigOptionKind, string[]> = {
  mode: ["mode"],
  model: ["model"],
  effort: ["thought_level", "effort", "reasoning_effort"],
};

export function findConfigOption(
  options: AcpConfigOption[],
  kind: ConfigOptionKind
): AcpConfigOption | null {
  const byCategory = options.find((option) => option.category === CATEGORY_BY_KIND[kind]);
  if (byCategory) {
    return byCategory;
  }
  const fallbackIds = FALLBACK_IDS_BY_KIND[kind];
  return options.find((option) => fallbackIds.includes(option.id)) ?? null;
}

/** Current value of a select option, or null when the agent does not expose that option. */
export function currentSelectValue(
  options: AcpConfigOption[],
  kind: ConfigOptionKind
): string | null {
  const option = findConfigOption(options, kind);
  if (!option || option.type !== "select" || typeof option.currentValue !== "string") {
    return null;
  }
  return option.currentValue;
}

export function selectOffersValue(option: AcpConfigOption, value: string): boolean {
  return option.type === "select" && (option.options ?? []).some((choice) => choice.value === value);
}

/** Applies a `current_mode_update` to the cached mode option so the detail view stays truthful. */
export function withCurrentMode(options: AcpConfigOption[], modeId: string): AcpConfigOption[] {
  return options.map((option) =>
    option.category === "mode" || option.id === "mode"
      ? { ...option, currentValue: modeId }
      : option
  );
}
