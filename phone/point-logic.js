// Pure helper for the Point tab; unit-tested without a DOM. Never trusts the ack.info wire shape.
export function pointLabel(info) {
  if (info?.edge === true) return 'nothing further that way';
  return [info?.role, info?.label].filter((s) => typeof s === 'string' && s).join(' · ');
}
