/** Translate the server's current option set. Changing a model can replace the effort choices. */
import type { SessionConfigOption, SessionConfigSelectOption, SessionOptionsResponse } from '@agentclientprotocol/sdk/unstable'
import type { HarnessModelCatalog, HarnessModelSelection, HarnessPermissionMode } from '@deepseek-ai/dsh-harness-interface'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { air, fields } from './extensions.ts'
import { type Connection, unsupported } from './connection.ts'

function select(state: SessionOptionsResponse, category: string) {
  const option = state.configOptions?.find(o => (o.category ?? o.id) === category && o.type === 'select')
  if (option?.type !== 'select') return
  const values = option.options.flatMap((item): SessionConfigSelectOption[] => 'options' in item ? item.options : [item])
  return { id: option.id, current: option.currentValue, values }
}

function choice({ value, name, description }: SessionConfigSelectOption) {
  return { id: value, name, ...(description ? { description } : {}) }
}

function reasoning(item: SessionConfigSelectOption, effort: ReturnType<typeof select>) {
  if (!effort) return
  const limits = fields(air(item._meta).reasoningEfforts)
  const values = limits.values
  if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) {
    return effort.values.length ? { efforts: effort.values.map(choice), defaultEffort: effort.current } : undefined
  }
  const options = new Map(effort.values.map(value => [value.value, choice(value)]))
  const allowed = new Set<string>(values)
  if (options.has('default')) allowed.add('default')
  const efforts = [...allowed].map(id => options.get(id) ?? { id, name: id })
  const selected = allowed.has(effort.current) ? effort.current : limits.recommended
  if (efforts.length) return { efforts, ...(typeof selected === 'string' && allowed.has(selected) ? { defaultEffort: selected } : {}) }
}

/** Read the advertised modes, including servers using session/set_mode.
 * @param state - options returned by the server.
 * @returns modes available for this connection.
 */
export function modes(state: SessionOptionsResponse): HarnessPermissionMode[] {
  return select(state, 'mode')?.values.map(choice)
    ?? state.modes?.availableModes.map(({ id, name, description }) => ({ id, name, ...(description ? { description } : {}) }))
    ?? []
}

/** The catalog contains only choices returned by ACP.
 * @param state - probe result.
 * @param configured - optional model from Settings.
 * @returns available models and any invalid default.
 */
export function catalog(state: SessionOptionsResponse, configured?: string): HarnessModelCatalog {
  const model = select(state, 'model')
  if (!model?.values.length) throw unsupported('model selection')
  const effort = select(state, 'thought_level')
  const requested = configured || model.current
  const valid = model.values.some(item => item.value === requested)
  const defaultModel = valid ? requested : model.current
  return {
    models: model.values.map((item) => {
      const levels = reasoning(item, effort)
      return { ...choice(item), default: item.value === defaultModel, ...(levels ? { reasoning: levels } : {}) }
    }),
    ...(model.values.some(item => item.value === defaultModel) ? { default: { model: defaultModel } } : {}),
    ...(valid ? {} : { error: `ACP model "${requested}" is unavailable. Refresh models and choose another default.` }),
  }
}

/** A session's controls always reflect the latest server response. */
export class Controls {
  private initialEffort: string | undefined
  constructor(private readonly peer: Connection, private readonly sessionId: string, private state: SessionOptionsResponse) {
    this.initialEffort = select(state, 'thought_level')?.current
  }

  /** Replace controls after a server notification or configuration change.
   * @param configOptions - Full set of session controls.
   */
  update(configOptions: SessionConfigOption[]): void {
    this.state = { ...this.state, configOptions }
  }

  /** Keep both ACP mode representations consistent.
   * @param mode - Server-reported permission mode.
   */
  modeChanged(mode: string): void {
    if (this.state.modes) this.state.modes.currentModeId = mode
    const option = this.state.configOptions?.find(o => (o.category ?? o.id) === 'mode')
    if (option?.type === 'select') option.currentValue = mode
  }

  /** Current model and reasoning level as reported by the server. */
  get selection(): HarnessModelSelection | undefined {
    const model = select(this.state, 'model')?.current
    const effort = select(this.state, 'thought_level')?.current
    if (model) return { model, ...(effort ? { reasoningEffort: effort } : {}) }
  }

  /** Set the model before choosing from its refreshed reasoning levels.
   * @param selection - Requested model and optional effort.
   * @param signal - Optional cancellation.
   * @returns Completion after the server acknowledges the selection.
   */
  async model(selection: HarnessModelSelection, signal?: AbortSignal): Promise<void> {
    const entry = select(this.state, 'model')
    let { model, reasoningEffort } = selection
    if (!entry?.values.some(o => o.value === model)) {
      // Older bindings use a default sentinel or the combined model/effort id.
      if (model === 'default' && entry) model = entry.current
      const combined = entry?.values.find(o => model.startsWith(o.value + '[') || model.startsWith(o.value + '-'))
      if (combined && !entry?.values.some(o => o.value === model)) {
        const suffix = model.slice(combined.value.length + 1).replace(/\]$/, '')
        if (select(this.state, 'thought_level')?.values.some(o => o.value === suffix)) {
          model = combined.value
          reasoningEffort ??= suffix
        }
      }
    }
    const target = entry?.values.find(item => item.value === model)
    const levels = target && reasoning(target, select(this.state, 'thought_level'))
    if (reasoningEffort && target && air(target._meta).reasoningEfforts && !levels?.efforts.some(e => e.id === reasoningEffort)) {
      throw unsupported(`thought level ${reasoningEffort} for ${model}`)
    }
    const changed = model !== entry?.current
    await this.set('model', model, signal)
    if (changed) this.initialEffort = select(this.state, 'thought_level')?.current
    const effort = reasoningEffort ?? this.initialEffort
    if (effort) await this.set('thought_level', effort, signal)
    if (this.selection?.model !== model) throw unsupported(`model ${model}`)
  }

  /** Apply a supported permission mode.
   * @param mode - Adapter-specific mode identifier.
   * @param signal - Optional cancellation.
   * @returns Completion after acknowledgement.
   */
  async mode(mode: string, signal?: AbortSignal): Promise<void> {
    if (this.peer.launch.adapter.id === 'antigravity' && mode === 'yolo' && this.peer.launch.mode === 'yolo') return
    if (select(this.state, 'mode')) return this.set('mode', mode, signal)
    const modes = this.state.modes
    if (!modes?.availableModes.some(item => item.id === mode)) throw unsupported(`mode ${mode}`)
    if (modes.currentModeId !== mode) {
      await this.peer.request('session/set_mode', { sessionId: this.sessionId, modeId: mode }, signal)
      modes.currentModeId = mode
    }
  }

  private async set(category: string, value: string, signal?: AbortSignal) {
    const entry = select(this.state, category)
    if (!entry?.values.some(o => o.value === value)) throw unsupported(`${category} ${value}`)
    if (entry.current === value) return
    const result = await this.peer.request('session/set_config_option', {
      sessionId: this.sessionId, configId: entry.id, value,
    }, signal)
    this.update(result.configOptions)
    if (select(this.state, category)?.current !== value) {
      throw new HarnessError(`ACP did not apply ${category} ${value}. Refresh the catalog.`, 'ACP_OPTION_REJECTED')
    }
  }
}
