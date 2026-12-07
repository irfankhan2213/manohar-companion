import type { Challan, ChallanLine } from '@saas/shared';

export function isImportedChallan(challan: Challan) {
  return challan.createdBy === 'tally_sync' || challan.id.startsWith('ch-tally-');
}

export function getChallanLineAmount(challan: Challan, line: ChallanLine): number | undefined {
  const known = line.priceKnown ?? (!isImportedChallan(challan) || Boolean(line.rate || line.amount));
  if (!known) return undefined;
  return line.priceKnown === true || line.amount ? line.amount : Math.round(line.qty * line.rate);
}

export function getChallanTotals(challan: Challan) {
  const amounts = challan.lines.map(line => getChallanLineAmount(challan, line));
  const gst = challan.gstAmount ?? 0;
  const roundOff = challan.roundOff ?? 0;
  if ((isImportedChallan(challan) && !amounts.length) || amounts.some(amount => amount === undefined)) {
    return { gst, roundOff };
  }
  const subtotal = amounts.reduce<number>((sum, amount) => sum + (amount ?? 0), 0);
  return { subtotal, gst, roundOff, total: subtotal + gst + roundOff };
}
