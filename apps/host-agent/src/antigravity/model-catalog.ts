// Only project the desktop's agent picker. The full response also contains
// account quota, experiments and models for unrelated tasks (images, search…).
export interface EffortModel {
  id: string;
  name: string;
  isDefault: boolean;
  supportedEfforts: string[];
  defaultEffort: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const validId = (id: string) => /^[A-Za-z0-9._-]{1,64}$/.test(id);

export function projectEffortModels(raw: unknown): EffortModel[] {
  const data = record(record(raw).response);
  const models = record(data.models);
  const deprecated = record(data.deprecatedModelIds);
  const order = new Set<string>();
  for (const sort of list(data.agentModelSorts)) {
    for (const group of list(record(sort).groups)) {
      for (const id of list(record(group).modelIds)) {
        if (
          typeof id === 'string' &&
          validId(id) &&
          Object.hasOwn(models, id) &&
          !Object.hasOwn(deprecated, id) &&
          record(models[id]).supportsThinking === true
        ) {
          order.add(id);
        }
      }
    }
  }
  const result: EffortModel[] = [];
  for (const [id, rawGroup] of Object.entries(record(data.groupedModels))) {
    if (!validId(id) || ['flash', 'pro', 'flash_lite'].includes(id)) continue;
    const group = record(rawGroup);
    const supported = new Set<string>();
    for (const level of list(group.supportedThinkingLevels)) {
      const suffix = record(level).thinkingSuffix;
      if (
        typeof suffix === 'string' &&
        /^[a-z][a-z0-9_]{0,23}$/.test(suffix) &&
        order.has(id + '-' + suffix)
      )
        supported.add(suffix);
    }
    const first = [...order].find(
      (key) => key.startsWith(id + '-') && supported.has(key.slice(id.length + 1)),
    );
    if (!first) continue;
    const preferred = group.defaultThinkingSuffix;
    const name = group.displayName;
    result.push({
      id,
      name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 96) : id,
      isDefault: false,
      supportedEfforts: [...supported],
      // Preselect a real option when the user picks a family in the mobile UI.
      defaultEffort:
        typeof preferred === 'string' && supported.has(preferred)
          ? preferred
          : first.slice(id.length + 1),
    });
  }
  return result;
}

export function resolveVariant(
  groups: EffortModel[],
  id: string,
  effort: string,
): string | undefined {
  const group = groups.find((group) => group.id === id);
  if (!group?.supportedEfforts.includes(effort)) return undefined;
  const variant = id + '-' + effort;
  return validId(variant) ? variant : undefined;
}
