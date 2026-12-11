export const APEX_CHAT_TARGETS = ['mac', 'mobile'] as const
export type ApexChatTarget = typeof APEX_CHAT_TARGETS[number]

export function isApexChatTarget(value: unknown): value is ApexChatTarget {
  return value === 'mac' || value === 'mobile'
}

export function apexChatTitle(target: ApexChatTarget): string {
  return target === 'mac' ? 'Apex Mac' : 'Apex Mobile'
}
