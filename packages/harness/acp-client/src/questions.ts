/** Map ACP form field keys and enum values independently of display labels. */
import { CreateElicitationRequest, ElicitationPropertySchema, MultiSelectItems,
  type EnumOption, type CreateElicitationResponse, type ElicitationContentValue,
} from '@agentclientprotocol/sdk/unstable'
import type { HarnessApprovalDecision } from '@deepseek-ai/dsh-harness-interface'
import { air, fields } from './extensions.ts'

const RECOMMENDED_SUFFIX = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i

function enums(values?: string[] | null) {
  return values?.map(value => ({ const: value, title: value }))
}

function isFreeTextField(field: ElicitationPropertySchema): boolean {
  return ElicitationPropertySchema.isString(field) && !field.oneOf && !field.enum
}

function resolveEnumValue(values: readonly EnumOption[], label: string): string | undefined {
  return values.find(v => v.title === label)?.const
    ?? values.find(v => v.title.replace(RECOMMENDED_SUFFIX, '') === label)?.const
}

interface CompanionField {
  key: string
  kind: 'custom' | 'codex-note'
}

interface QuestionForm {
  questions: {
    question: string
    header: string | null | undefined
    multiSelect: boolean
    options: { label: string; description: string | null | undefined }[] | undefined
  }[]
  answer(decision?: HarnessApprovalDecision): CreateElicitationResponse
}

/** Build questions for the existing interactive approval path.
 * @param request - incoming ACP request.
 * @param adapterId - optional ACP adapter identifier for provider-specific title layout.
 * @returns question input and an answer encoder, or undefined for unsupported forms.
 */
export function form(request: CreateElicitationRequest, adapterId?: string): QuestionForm | undefined {
  if (!CreateElicitationRequest.isForm(request)) return
  const schema = request.requestedSchema
  const properties = schema.properties ?? {}
  const companions = new Map<string, CompanionField>()
  const companionKeys = new Set<string>()
  for (const [key, field] of Object.entries(properties)) {
    if (key.endsWith('_custom') || (key.endsWith('_other') && isFreeTextField(field))) {
      const owner = key.slice(0, key.endsWith('_custom') ? -7 : -6)
      if (owner && properties[owner]) {
        companions.set(owner, { key, kind: 'custom' })
        companionKeys.add(key)
      }
      continue
    }
    const meta = fields(fields(field)._meta)
    const codexMeta = fields(meta.codex)
    if (codexMeta.role === 'user_note' && typeof codexMeta.questionId === 'string' && properties[codexMeta.questionId]) {
      companions.set(codexMeta.questionId, { key, kind: 'codex-note' })
      companionKeys.add(key)
      continue
    }
    const airCustom = fields(air(meta).customAnswer)
    if (airCustom.isCustomAnswer === true && typeof airCustom.questionId === 'string' && properties[airCustom.questionId]) {
      companions.set(airCustom.questionId, { key, kind: 'custom' })
      companionKeys.add(key)
    }
  }

  const primaryEntries = Object.entries(properties).filter(([key]) => !companionKeys.has(key))
  const single = primaryEntries.length === 1
  const requestIsCodex = 'codex' in fields(request._meta)
  const fieldsList: {
    key: string
    question: string
    header: string | null | undefined
    multiSelect: boolean
    values: EnumOption[] | undefined
  }[] = []
  for (const [key, field] of primaryEntries) {
    const multiSelect = ElicitationPropertySchema.isArray(field)
    let values: EnumOption[] | undefined
    if (multiSelect) {
      if (MultiSelectItems.isTitled(field.items)) values = field.items.anyOf
      else if (MultiSelectItems.isString(field.items)) values = enums(field.items.enum)
      if (!values) return
    } else if (ElicitationPropertySchema.isString(field)) {
      values = field.oneOf ?? enums(field.enum)
    } else return
    const isCodex = requestIsCodex || 'codex' in fields(fields(field)._meta)
    let question: string
    let header: string | null | undefined
    if (isCodex || adapterId === 'antigravity') {
      question = field.title || field.description || request.message || key
      header = field.description
    } else if (single) {
      question = field.description || request.message || field.title || key
      header = field.description || request.message ? field.title : undefined
    } else {
      question = field.description || field.title || request.message || key
      header = field.description ? field.title : undefined
    }
    fieldsList.push({ key, question, header, multiSelect, values })
  }
  if (!fieldsList.length) return
  const questions = fieldsList.map(({ question, header, values, multiSelect }) => ({
    question, header, multiSelect, options: values?.map(option => ({ label: option.title, description: option.description })),
  }))
  function answer(decision: HarnessApprovalDecision | undefined): CreateElicitationResponse {
    if (!decision) return { action: 'cancel' }
    const rows = decision.responses
    if (decision.optionId !== 'submit' || !rows) return { action: 'decline' }
    const content = new Map<string, ElicitationContentValue>()
    for (const [i, field] of fieldsList.entries()) {
      const row = rows.find(r => r.id === 'q_' + String(i))
      if (!row) continue
      const selected: string[] = []
      for (const label of row.selected) {
        const value = field.values ? resolveEnumValue(field.values, label) : undefined
        if (field.values && value === undefined) return { action: 'decline' }
        selected.push(value ?? label)
      }
      const companion = companions.get(field.key)
      const customText = row.custom?.trim() ? row.custom : undefined
      if (customText !== undefined) {
        if (companion?.kind === 'custom') {
          content.set(companion.key, customText)
        } else if (companion?.kind === 'codex-note') {
          if (!field.multiSelect && selected.length === 0) {
            if (field.values?.some(v => v.const === 'None of the above')) {
              selected.push('None of the above')
              content.set(companion.key, customText)
            } else {
              content.set(field.key, customText)
            }
          } else {
            content.set(companion.key, customText)
          }
        } else if (!field.values) {
          selected.push(customText)
        } else {
          return { action: 'decline' }
        }
      }
      if (!content.has(field.key)) {
        if (field.multiSelect) {
          if (selected.length > 0 || (customText === undefined && row.selected.length === 0 && fieldsList.length === 1)) {
            content.set(field.key, selected)
          }
        } else if (selected.length === 1 && selected[0] !== undefined) {
          content.set(field.key, selected[0])
        } else if (selected.length > 1) {
          return { action: 'decline' }
        }
      }
    }
    if (!content.size || schema.required?.some(key => !content.has(key))) return { action: 'decline' }
    return { action: 'accept', content: Object.fromEntries(content) }
  }
  return { questions, answer }
}
