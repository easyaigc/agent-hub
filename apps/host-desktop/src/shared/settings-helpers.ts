import type {
  AgentModelCatalogDto,
  AgentModelCatalogsSnapshotDto,
  AgentModelOptionDto,
  DefaultModelAgentId,
  DefaultModelsSettingsDto,
  UpdateUserSettingsInputDto,
} from './ipc-contract.js';

export const SETTINGS_AGENT_IDS: readonly DefaultModelAgentId[] = [
  'antigravity',
  'codex',
  'easywork',
];

export interface AgentDefaultModelDraft {
  model: string;
  effort: string;
}

export type DefaultModelsDraft = Record<DefaultModelAgentId, AgentDefaultModelDraft>;

export interface SelectOptionItem {
  value: string;
  label: string;
  preserved?: boolean;
}

export function createDraftFromSettings(
  defaultModels?: DefaultModelsSettingsDto | null,
): DefaultModelsDraft {
  return {
    antigravity: {
      model: defaultModels?.antigravity?.model ?? '',
      effort: defaultModels?.antigravity?.effort ?? '',
    },
    codex: {
      model: defaultModels?.codex?.model ?? '',
      effort: defaultModels?.codex?.effort ?? '',
    },
    easywork: {
      model: defaultModels?.easywork?.model ?? '',
      effort: defaultModels?.easywork?.effort ?? '',
    },
  };
}

export function isSettingsDraftDirty(
  draft: DefaultModelsDraft,
  saved?: DefaultModelsSettingsDto | null,
): boolean {
  const baseline = createDraftFromSettings(saved);
  for (const agent of SETTINGS_AGENT_IDS) {
    if (
      draft[agent].model.trim() !== baseline[agent].model.trim() ||
      draft[agent].effort.trim() !== baseline[agent].effort.trim()
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Builds a minimal patch containing ONLY changed agent entries when `saved` is supplied,
 * preventing unrelated agents from being overwritten.
 */
export function buildSettingsUpdateInput(
  draft: DefaultModelsDraft,
  saved?: DefaultModelsSettingsDto | null,
): UpdateUserSettingsInputDto {
  const toNull = (val: string): string | null => {
    const trimmed = val.trim();
    return trimmed ? trimmed : null;
  };
  const defaultModels: NonNullable<UpdateUserSettingsInputDto['defaultModels']> = {};

  for (const agent of SETTINGS_AGENT_IDS) {
    const nextModel = toNull(draft[agent].model);
    const nextEffort = agent === 'antigravity' && !nextModel ? null : toNull(draft[agent].effort);
    if (saved) {
      const prevModel = saved[agent]?.model ?? null;
      const prevEffort = saved[agent]?.effort ?? null;
      if (nextModel === prevModel && nextEffort === prevEffort) {
        continue;
      }
      const agentPatch: { model?: string | null; effort?: string | null } = {};
      if (nextModel !== prevModel) agentPatch.model = nextModel;
      if (nextEffort !== prevEffort) agentPatch.effort = nextEffort;
      defaultModels[agent] = agentPatch;
    } else {
      defaultModels[agent] = { model: nextModel, effort: nextEffort };
    }
  }

  return { defaultModels };
}

export function findCatalogModel(
  catalog: AgentModelCatalogDto | null | undefined,
  modelId: string,
): AgentModelOptionDto | undefined {
  const trimmed = modelId.trim();
  if (!trimmed || !catalog) return undefined;
  return catalog.models.find((m) => m.id === trimmed);
}

/**
 * Validates draft against currently loaded live catalogs and previously saved settings.
 * Returns a user-visible validation error message if invalid (e.g. Antigravity effortModel missing effort,
 * or attempting to clear a saved Antigravity model's effort while offline/unknown catalog).
 */
export function validateSettingsDraft(
  draft: DefaultModelsDraft,
  catalogs?: AgentModelCatalogsSnapshotDto | null,
  saved?: DefaultModelsSettingsDto | null,
): string | null {
  const agyModelId = draft.antigravity.model.trim();
  const agyEffort = draft.antigravity.effort.trim();
  if (agyModelId) {
    const agyCatalog = catalogs?.antigravity;
    const agyModel = agyCatalog?.available ? findCatalogModel(agyCatalog, agyModelId) : undefined;
    if (agyModel) {
      if (agyModel.supportedEfforts.length > 0 && !agyEffort) {
        return `Antigravity 模型 ${agyModel.name} 需要指定支持的推理强度（${agyModel.supportedEfforts.join(' / ')}）`;
      }
    } else if (
      saved?.antigravity?.model?.trim() === agyModelId &&
      Boolean(saved.antigravity.effort?.trim()) &&
      !agyEffort
    ) {
      return 'Antigravity 终端当前离线或目录未知，不能单独清空已保存模型的推理强度（请保留原配对或点击“恢复终端默认”）';
    }
  }
  return null;
}

/**
 * Validates scheduled-task model/effort fields before submit against live catalog when available.
 */
export function validateScheduledTaskModel(
  agent: DefaultModelAgentId,
  modelRaw: string,
  effortRaw: string,
  catalog?: AgentModelCatalogDto | null,
): string | null {
  const modelId = modelRaw.trim();
  const effort = effortRaw.trim();
  if (agent === 'antigravity') {
    if (!modelId && effort) {
      return 'Antigravity 指定推理强度时必须同时指定模型';
    }
    if (modelId && catalog?.available) {
      const modelMeta = findCatalogModel(catalog, modelId);
      if (modelMeta) {
        if (modelMeta.supportedEfforts.length > 0 && !effort) {
          return `Antigravity 模型 ${modelMeta.name} 需要指定支持的推理强度（${modelMeta.supportedEfforts.join(' / ')}）`;
        }
        if (effort && !modelMeta.supportedEfforts.includes(effort.toLowerCase())) {
          return modelMeta.supportedEfforts.length > 0
            ? `Antigravity 模型 ${modelMeta.name} 不支持推理强度 ${effort}（可选：${modelMeta.supportedEfforts.join(' / ')}）`
            : `Antigravity 模型 ${modelMeta.name} 不支持额外推理强度参数，请清空推理强度`;
        }
      }
    }
  }
  return null;
}

/**
 * Builds `<select>` options for a given agent's default model.
 * Never drops an already-saved model ID when the terminal is offline or the model is not in the live catalog.
 */
export function buildModelSelectOptions(
  catalog: AgentModelCatalogDto | null | undefined,
  currentValue: string,
): SelectOptionItem[] {
  const options: SelectOptionItem[] = [{ value: '', label: '跟随目标终端自身默认（不覆盖）' }];
  const trimmed = currentValue.trim();
  const liveModels = catalog?.models ?? [];
  const inLiveCatalog = Boolean(trimmed && liveModels.some((m) => m.id === trimmed));

  if (trimmed && !inLiveCatalog) {
    options.push({
      value: trimmed,
      label: `${trimmed}（已保存 · 当前未在在线目录中）`,
      preserved: true,
    });
  }

  for (const m of liveModels) {
    const baseLabel = m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id;
    const defaultSuffix = m.isDefault ? ' · 终端默认' : '';
    options.push({
      value: m.id,
      label: `${baseLabel}${defaultSuffix}`,
    });
  }
  return options;
}

/**
 * Builds `<select>` options for an agent's default reasoning effort.
 * Uses the selected model's `supportedEfforts` when online, while safely preserving any saved value offline.
 * For Antigravity `effortModels` (`supportedEfforts.length > 0`), Host requires a concrete effort,
 * so the empty "follow default" option is omitted when a valid effort is already chosen.
 */
export function buildEffortSelectOptions(
  catalog: AgentModelCatalogDto | null | undefined,
  selectedModelId: string,
  currentEffort: string,
  agent?: DefaultModelAgentId,
  savedEffort?: string | null,
): {
  options: SelectOptionItem[];
  hasCatalogEfforts: boolean;
  preservedOffline: boolean;
  requiresExplicitEffort: boolean;
  lockedOfflinePair: boolean;
} {
  const selectedModel = findCatalogModel(catalog, selectedModelId);
  const supported = selectedModel?.supportedEfforts ?? [];
  const trimmedEffort = currentEffort.trim();
  const trimmedSavedEffort = (savedEffort ?? '').trim();
  const inSupported = Boolean(trimmedEffort && supported.includes(trimmedEffort));
  const lockedOfflinePair =
    agent === 'antigravity' &&
    Boolean(selectedModelId.trim()) &&
    !selectedModel &&
    Boolean(trimmedEffort || trimmedSavedEffort);
  const requiresExplicitEffort =
    (agent === 'antigravity' && supported.length > 0) || lockedOfflinePair;

  const options: SelectOptionItem[] = [];
  if (!requiresExplicitEffort) {
    options.push({ value: '', label: '跟随模型默认（不覆盖）' });
  } else if (!trimmedEffort) {
    options.push({ value: '', label: '请选择推理强度（必选）' });
  }

  if (trimmedEffort && !inSupported) {
    options.push({
      value: trimmedEffort,
      label: `${trimmedEffort}（已保存）`,
      preserved: true,
    });
  }

  for (const level of supported) {
    const defaultSuffix = selectedModel?.defaultEffort === level ? ' · 默认' : '';
    options.push({
      value: level,
      label: `${level}${defaultSuffix}`,
    });
  }

  return {
    options,
    hasCatalogEfforts: supported.length > 0,
    preservedOffline: Boolean(trimmedEffort && !inSupported),
    requiresExplicitEffort,
    lockedOfflinePair,
  };
}

/**
 * Applies a model selection change to an agent's draft while ensuring effort remains compatible.
 * For Antigravity `effortModels`, auto-selects `defaultEffort || supportedEfforts[0]` so
 * Host `bridge.ts` never rejects a group ID missing effort.
 */
export function applyAgentModelSelection(
  agent: DefaultModelAgentId,
  prev: AgentDefaultModelDraft,
  nextModelRaw: string,
  catalog: AgentModelCatalogDto | null | undefined,
): AgentDefaultModelDraft {
  const nextModel = nextModelRaw.trim();
  if (!nextModel) {
    return { model: '', effort: '' };
  }
  const modelMeta = findCatalogModel(catalog, nextModel);
  if (!modelMeta) {
    return {
      model: nextModel,
      effort: nextModel === prev.model.trim() ? prev.effort : '',
    };
  }
  if (modelMeta.supportedEfforts.length === 0) {
    return { model: nextModel, effort: '' };
  }
  if (prev.effort.trim() && modelMeta.supportedEfforts.includes(prev.effort.trim())) {
    return { model: nextModel, effort: prev.effort.trim() };
  }
  if (agent === 'antigravity') {
    const fallbackEffort =
      modelMeta.defaultEffort && modelMeta.supportedEfforts.includes(modelMeta.defaultEffort)
        ? modelMeta.defaultEffort
        : (modelMeta.supportedEfforts[0] ?? '');
    return { model: nextModel, effort: fallbackEffort };
  }
  return { model: nextModel, effort: '' };
}

/**
 * Resolves scheduled-task create form prefill for model & effort from saved user settings.
 * Never prefills when `sessionMode === 'reuse'` (existing session protection).
 */
export function resolveScheduledTaskPrefill(
  agent: DefaultModelAgentId,
  sessionMode: 'new-archive' | 'new-keep' | 'reuse',
  defaultModels?: DefaultModelsSettingsDto | null,
): { model: string; effort: string } {
  if (sessionMode === 'reuse') {
    return { model: '', effort: '' };
  }
  const cfg = defaultModels?.[agent];
  const model = cfg?.model?.trim() ?? '';
  const effort = agent === 'antigravity' && !model ? '' : (cfg?.effort?.trim() ?? '');
  return { model, effort };
}

export type ScheduledTaskFieldSource = 'prefill' | 'manual' | 'saved';

export interface ScheduledTaskModelFieldState {
  model: string;
  effort: string;
  modelSource: ScheduledTaskFieldSource;
  effortSource: ScheduledTaskFieldSource;
}

export function createScheduledTaskModelState(
  agent: DefaultModelAgentId,
  sessionMode: 'new-archive' | 'new-keep' | 'reuse',
  defaultModels?: DefaultModelsSettingsDto | null,
): ScheduledTaskModelFieldState {
  const prefill = resolveScheduledTaskPrefill(agent, sessionMode, defaultModels);
  return {
    model: prefill.model,
    effort: prefill.effort,
    modelSource: 'prefill',
    effortSource: 'prefill',
  };
}

/**
 * Backfills untouched prefill fields when `getUserSettings()` resolves after create mode opened.
 */
export function backfillScheduledTaskModelState(
  state: ScheduledTaskModelFieldState,
  agent: DefaultModelAgentId,
  sessionMode: 'new-archive' | 'new-keep' | 'reuse',
  defaultModels?: DefaultModelsSettingsDto | null,
): ScheduledTaskModelFieldState {
  if (sessionMode === 'reuse') return state;
  const prefill = resolveScheduledTaskPrefill(agent, sessionMode, defaultModels);
  const nextModel = state.modelSource === 'prefill' ? prefill.model : state.model;
  let nextEffort = state.effort;
  if (state.effortSource === 'prefill') {
    if (state.modelSource === 'prefill') {
      nextEffort = prefill.effort;
    } else if (nextModel.trim() && nextModel.trim() === prefill.model) {
      nextEffort = prefill.effort;
    }
  }
  return {
    ...state,
    model: nextModel,
    effort: nextEffort,
  };
}

/**
 * Handles switching target Agent in the Scheduled Task form.
 * Never leaks one Agent's model/effort onto a different Agent.
 */
export function handleScheduledTaskAgentChange(
  nextAgent: DefaultModelAgentId,
  sessionMode: 'new-archive' | 'new-keep' | 'reuse',
  creating: boolean,
  defaultModels?: DefaultModelsSettingsDto | null,
): ScheduledTaskModelFieldState {
  if (creating) {
    return createScheduledTaskModelState(nextAgent, sessionMode, defaultModels);
  }
  return {
    model: '',
    effort: '',
    modelSource: 'saved',
    effortSource: 'saved',
  };
}

/**
 * Handles switching sessionMode in the Scheduled Task form.
 * Entering `reuse` ALWAYS clears inherited/prefilled/prior-mode model & effort so existing sessions
 * are never accidentally overwritten (user can still explicitly enter an override AFTER entering reuse).
 */
export function handleScheduledTaskSessionModeChange(
  state: ScheduledTaskModelFieldState,
  agent: DefaultModelAgentId,
  prevSessionMode: 'new-archive' | 'new-keep' | 'reuse',
  nextSessionMode: 'new-archive' | 'new-keep' | 'reuse',
  creating: boolean,
  defaultModels?: DefaultModelsSettingsDto | null,
): ScheduledTaskModelFieldState {
  if (nextSessionMode === 'reuse' && prevSessionMode !== 'reuse') {
    return {
      model: '',
      effort: '',
      modelSource: 'prefill',
      effortSource: 'prefill',
    };
  }
  if (prevSessionMode === 'reuse' && nextSessionMode !== 'reuse' && creating) {
    const prefill = resolveScheduledTaskPrefill(agent, nextSessionMode, defaultModels);
    return {
      model: state.modelSource === 'manual' ? state.model : prefill.model,
      effort:
        state.effortSource === 'manual'
          ? state.effort
          : state.modelSource === 'manual' && state.model.trim() !== prefill.model
            ? ''
            : prefill.effort,
      modelSource: state.modelSource,
      effortSource: state.effortSource,
    };
  }
  return state;
}

/**
 * Handles manual edits to the model field in the Scheduled Task form.
 * - Clearing model clears inherited/saved effort (and always clears Antigravity effort).
 * - Changing model clears stale prefilled/saved effort (or incompatible effort when live catalog is known).
 * - In create non-reuse mode, if effort was not manually edited and the user re-enters the default model
 *   (or an online Antigravity effortModel), restores the matching default effort automatically.
 */
export function handleScheduledTaskModelInput(
  state: ScheduledTaskModelFieldState,
  agent: DefaultModelAgentId,
  nextModelRaw: string,
  defaultModels?: DefaultModelsSettingsDto | null,
  options?: {
    creating?: boolean;
    sessionMode?: 'new-archive' | 'new-keep' | 'reuse';
    catalog?: AgentModelCatalogDto | null | undefined;
  },
): ScheduledTaskModelFieldState {
  const prevTrimmed = state.model.trim();
  const trimmed = nextModelRaw.trim();
  const modelChanged = trimmed !== prevTrimmed;
  const creating = options?.creating ?? false;
  const sessionMode = options?.sessionMode ?? 'new-archive';
  const prefill = resolveScheduledTaskPrefill(agent, sessionMode, defaultModels);
  const catalogModel = options?.catalog?.available
    ? findCatalogModel(options.catalog, trimmed)
    : undefined;

  let nextEffort = state.effort;
  let nextEffortSource = state.effortSource;

  if (!trimmed) {
    if (state.effortSource !== 'manual' || agent === 'antigravity') {
      nextEffort = '';
      nextEffortSource = creating ? 'prefill' : 'saved';
    }
  } else if (modelChanged) {
    if (creating && sessionMode !== 'reuse' && state.effortSource === 'prefill') {
      if (trimmed === prefill.model && prefill.effort) {
        nextEffort = prefill.effort;
      } else if (
        agent === 'antigravity' &&
        catalogModel &&
        catalogModel.supportedEfforts.length > 0
      ) {
        nextEffort =
          catalogModel.defaultEffort &&
          catalogModel.supportedEfforts.includes(catalogModel.defaultEffort)
            ? catalogModel.defaultEffort
            : (catalogModel.supportedEfforts[0] ?? '');
      } else {
        nextEffort = '';
      }
    } else if (catalogModel) {
      if (catalogModel.supportedEfforts.length === 0) {
        nextEffort = '';
        nextEffortSource = creating ? 'prefill' : 'saved';
      } else if (
        !state.effort.trim() ||
        !catalogModel.supportedEfforts.includes(state.effort.trim().toLowerCase())
      ) {
        if (agent === 'antigravity') {
          nextEffort =
            catalogModel.defaultEffort &&
            catalogModel.supportedEfforts.includes(catalogModel.defaultEffort)
              ? catalogModel.defaultEffort
              : (catalogModel.supportedEfforts[0] ?? '');
        } else {
          nextEffort = '';
        }
        nextEffortSource = creating ? 'prefill' : 'saved';
      }
    } else if (state.effortSource !== 'manual') {
      nextEffort = '';
      nextEffortSource = creating ? 'prefill' : 'saved';
    }
  }

  return {
    model: nextModelRaw,
    effort: nextEffort,
    modelSource: 'manual',
    effortSource: nextEffortSource,
  };
}

export function handleScheduledTaskEffortInput(
  state: ScheduledTaskModelFieldState,
  nextEffortRaw: string,
): ScheduledTaskModelFieldState {
  return {
    ...state,
    effort: nextEffortRaw,
    effortSource: 'manual',
  };
}
