export function skipReason(reason: string | false | undefined) {
  return reason ? { meta: { skipReason: reason } } : {};
}
