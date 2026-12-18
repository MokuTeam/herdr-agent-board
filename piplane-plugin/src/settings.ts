import type { SettingSpec } from '@piplane/engine'
import type { Binding } from './team.ts'

const hubGroup = { scope: 'machine', group: 'Team hub' } as const
const trigger = { scope: 'session', kind: 'switch', layered: true, group: 'When the agent answers' } as const

export const hubSetting = {
  ...hubGroup,
  key: 'hub',
  kind: 'text',
  default: '',
  maxLength: 300,
  label: 'Hub address',
  description: 'The team hub, ws://… on a tailnet or wss://… on a domain. Ask the hub’s admin.',
} satisfies SettingSpec
export const personNameSetting = {
  ...hubGroup,
  key: 'personName',
  kind: 'text',
  default: '',
  maxLength: 40,
  label: 'Your name on the team',
  description: 'What teammates see for your own messages.',
} satisfies SettingSpec
export const agentsNameSetting = {
  ...hubGroup,
  key: 'agentsName',
  kind: 'text',
  default: '',
  maxLength: 40,
  label: 'Your agents’ name on the team',
  description: 'A second team member for your agents, so their messages never look like yours.',
} satisfies SettingSpec
export const personInviteSetting = {
  ...hubGroup,
  key: 'personInvite',
  kind: 'secret',
  default: '',
  maxLength: 200,
  label: 'Invite code for you',
  description: 'One-time hab-… code from the hub’s admin. Used once by Join in the MokuBoard tab.',
} satisfies SettingSpec
export const agentsInviteSetting = {
  ...hubGroup,
  key: 'agentsInvite',
  kind: 'secret',
  default: '',
  maxLength: 200,
  label: 'Invite code for your agents',
  description: 'A second one-time hab-… code, for the agents member.',
} satisfies SettingSpec

export const connectedSetting = {
  key: 'connected',
  scope: 'session',
  kind: 'switch',
  default: false,
  layered: true,
  label: 'Connected to MokuBoard Team',
  description: 'This session mirrors one team conversation and answers in it.',
} satisfies SettingSpec
export const conversationSetting = {
  key: 'conversation',
  scope: 'session',
  kind: 'text',
  default: 'team/general',
  maxLength: 200,
  layered: true,
  label: 'Conversation',
  description:
    'Where this session listens and answers: one conversation, or * for all of them. Set by the tab’s “Listen to all conversations” switch.',
  advanced: true,
} satisfies SettingSpec

/** What the tab shows; never what the session listens to (that is `conversation`). */
export const viewingSetting = {
  key: 'viewing',
  scope: 'session',
  kind: 'text',
  default: '',
  maxLength: 200,
  sessionOnly: true,
  label: 'Shown conversation',
  description: 'The conversation the MokuBoard tab shows. Chosen in the tab.',
  advanced: true,
} satisfies SettingSpec

export const triggerMentionSetting = {
  ...trigger,
  key: 'triggerMention',
  default: true,
  label: 'Mention of your agents',
  description: 'Start a turn when someone writes @<your agents’ name> or another of its names.',
} satisfies SettingSpec
export const triggerReplySetting = {
  ...trigger,
  key: 'triggerReply',
  default: true,
  label: 'Reply to your agents',
  description: 'Start a turn when someone replies to a message of your agents.',
} satisfies SettingSpec
export const triggerDirectSetting = {
  ...trigger,
  key: 'triggerDirect',
  default: true,
  label: 'Direct message to your agents',
  description: 'Start a turn for a teammate’s message to your agents’ member in a pair conversation.',
} satisfies SettingSpec
export const triggerOwnerSetting = {
  ...trigger,
  key: 'triggerOwner',
  default: false,
  label: 'Every message from me',
  description: 'Start a turn for each message you send from this tab.',
} satisfies SettingSpec
export const triggerTrustedSetting = {
  ...trigger,
  key: 'triggerTrusted',
  default: false,
  label: 'Every message from trusted members',
  description: 'Start a turn for any message from a teammate named below.',
} satisfies SettingSpec
export const triggerAgentsSetting = {
  ...trigger,
  key: 'triggerAgents',
  default: false,
  advanced: true,
  label: 'Messages from teammates’ agents',
  description:
    'Let a teammate’s agent start turns when it matches a trigger. Off keeps two agents from talking in a loop.',
} satisfies SettingSpec
export const aliasesSetting = {
  key: 'aliases',
  scope: 'session',
  kind: 'text',
  default: '',
  maxLength: 400,
  layered: true,
  label: 'Other names of your agents',
  description: 'Comma-separated words that count as a mention, for example “@bot, lobster”.',
} satisfies SettingSpec
export const trustedSetting = {
  key: 'trusted',
  scope: 'session',
  kind: 'text',
  default: '',
  maxLength: 1000,
  layered: true,
  label: 'Trusted members',
  description:
    'Comma-separated peer ids (preferred) or roster names of teammates whose every message may start a turn. Names are pinned to the peer id when first matched.',
} satisfies SettingSpec

export const settings: SettingSpec[] = [
  hubSetting,
  personNameSetting,
  agentsNameSetting,
  personInviteSetting,
  agentsInviteSetting,
  connectedSetting,
  conversationSetting,
  viewingSetting,
  triggerMentionSetting,
  triggerReplySetting,
  triggerDirectSetting,
  triggerOwnerSetting,
  triggerTrustedSetting,
  triggerAgentsSetting,
  aliasesSetting,
  trustedSetting,
]

const list = (v: unknown): string[] =>
  typeof v === 'string'
    ? v
        .split(',')
        .map(x => x.trim())
        .filter(Boolean)
    : []
const on = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d)

export function bindingOf(values: Readonly<Record<string, unknown>>): Binding {
  return {
    connected: on(values.connected, false),
    conversation: typeof values.conversation === 'string' && values.conversation ? values.conversation : 'team/general',
    viewing: typeof values.viewing === 'string' ? values.viewing : '',
    triggerMention: on(values.triggerMention, true),
    triggerReply: on(values.triggerReply, true),
    triggerDirect: on(values.triggerDirect, true),
    triggerOwner: on(values.triggerOwner, false),
    triggerTrusted: on(values.triggerTrusted, false),
    triggerAgents: on(values.triggerAgents, false),
    aliases: list(values.aliases),
    trusted: list(values.trusted),
  }
}
