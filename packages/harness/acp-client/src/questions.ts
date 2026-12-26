/** Map ACP form field keys and enum values independently of display labels. */
import { CreateElicitationRequest, ElicitationPropertySchema, MultiSelectItems,
  type EnumOption, type CreateElicitationResponse, type ElicitationContentValue,
} from '@agentclientprotocol/sdk/unstable'
import type { HarnessApprovalDecision } from '@deepseek-ai/dsh-harness-interface'

function enums(values?: string[] | null) {
  return values?.map(value => ({ const: value, title: value }))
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
 * @returns question input and an answer encoder, or undefined for unsupported forms.
 */
export function form(request: CreateElicitationRequest): QuestionForm | undefined {
  if (!CreateElicitationRequest.isForm(request)) return
  const schema = request.requestedSchema
  const properties = schema.properties ?? {}
  const fields: {
    key: string
    question: string
    header: string | null | undefined
    multiSelect: boolean
    values: EnumOption[] | undefined
  }[] = []
  for (const [key, field] of Object.entries(properties)) {
    if (key.endsWith('_custom') && properties[key.slice(0, -7)]) continue
    const multiSelect = ElicitationPropertySchema.isArray(field)
    let values: EnumOption[] | undefined
    if (multiSelect) {
      if (MultiSelectItems.isTitled(field.items)) values = field.items.anyOf
      else if (MultiSelectItems.isString(field.items)) values = enums(field.items.enum)
      if (!values) return
    } else if (ElicitationPropertySchema.isString(field)) {
      values = field.oneOf ?? enums(field.enum)
    } else return
    const question = field.description || request.message || field.title || key
    fields.push({ key, question, header: field.title, multiSelect, values })
  }
  if (!fields.length) return
  const questions = fields.map(({ question, header, values, multiSelect }) => ({
    question, header, multiSelect, options: values?.map(option => ({ label: option.title, description: option.description })),
  }))
  function answer(decision: HarnessApprovalDecision | undefined): CreateElicitationResponse {
    if (!decision) return { action: 'cancel' }
    const rows = decision.responses
    if (decision.optionId !== 'submit' || !rows) return { action: 'decline' }
    const content = new Map<string, ElicitationContentValue>()
    for (const [i, field] of fields.entries()) {
      const row = rows.find(r => r.id === 'q_' + String(i))
      if (!row) continue
      const selected: string[] = []
      for (const label of row.selected) {
        const value = field.values?.find(v => v.title === label)?.const
        if (field.values && value === undefined) return { action: 'decline' }
        selected.push(value ?? label)
      }
      if (row.custom) {
        const customKey = field.key + '_custom'
        if (properties[customKey]) content.set(customKey, row.custom)
        else if (!field.values) selected.push(row.custom)
        else return { action: 'decline' }
      }
      if (field.multiSelect) content.set(field.key, selected)
      else if (selected.length === 1 && selected[0] !== undefined) content.set(field.key, selected[0])
      else if (selected.length) return { action: 'decline' }
    }
    if (!content.size || schema.required?.some(key => !content.has(key))) return { action: 'decline' }
    return { action: 'accept', content: Object.fromEntries(content) }
  }
  return { questions, answer }
}
