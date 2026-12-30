const maxDescriptionCodePoints = 4096;
const maxLinkCodePoints = 2048;
export const maxReasonCodePoints = 1024;

export function exceedsLength(value: string, limit: number): boolean {
  return [...value.trim()].length > limit;
}

export function descriptionError(value: string): string | undefined {
  if (exceedsLength(value, maxDescriptionCodePoints)) return `Сократите описание до ${maxDescriptionCodePoints} символов`;
}

export function reasonLengthError(value: string): string | undefined {
  if (exceedsLength(value, maxReasonCodePoints)) return `Сократите причину до ${maxReasonCodePoints} символов`;
}

export function linkLengthError(value: string): string | undefined {
  if (exceedsLength(value, maxLinkCodePoints)) return `Сократите ссылку до ${maxLinkCodePoints} символов`;
}

// Match the raw authority before URL decodes escapes or normalizes the host.
// Percent escapes are allowed in user information, paths, queries and fragments.
const linkAuthority = /^https?:\/\/(?:[a-z0-9._~!$&'()*+,;=:@%-]*@)?(?:[\p{L}\p{M}\p{N}._~!$&'()*+,;=-]+|\[[0-9a-f:.]+\])(?::\d*)?(?:[/?#]|$)/iu;

export function linkError(value: string): string | undefined {
  const link = value.trim();
  const lengthError = linkLengthError(link);
  if (lengthError) return lengthError;
  if (link) {
    const url = /^t\.me\/.+/i.test(link) ? 'https://' + link : link;
    try {
      const {hostname} = new URL(url);
      if (!linkAuthority.test(url) || /[\s\p{Cc}\\]|%(?![0-9a-f]{2})/iu.test(url)
        || !hostname || hostname.startsWith('.')) throw Error();
    } catch {
      return 'Пример ссылки — https://example.org или t.me/example_bot';
    }
  }
}
