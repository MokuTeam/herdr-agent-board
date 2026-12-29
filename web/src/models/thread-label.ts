// #1749: the lane was renamed. Only the presentation changes, never the stored lane or thread id.
export const threadLabel = (text: string): string =>
  text.replace(/(?<![\w/\\#.-])ndrive(?=-\d{1,9}(?![\w-]))/gi, 'inDrive')

export const cardLabel = (name: string): string => threadLabel(name).replace(/^ndrive(?=\s*·)/i, 'inDrive')

export const storedThreadKey = (key: string): string => key.replace(/^indrive(?=-\d{1,9}(?:@|$))/i, 'ndrive')
