import { toStroops } from '../../stellar/amount.util';
const a = '123e4567-e89b-12d3-a456-426614174000';
const b = '223e4567-e89b-12d3-a456-426614174001';
type Deltas = Record<string, string>;
export interface EscrowScenarioVector {
  name: string;
  stake: string;
  feesEnabled: boolean;
  initialBalances: Record<string, string>;
  funding: string[];
  winnerId?: string;
  outcome: 'win' | 'draw';
  expectedDeltas: Deltas;
  expectedDifference?: { actualDeltas: Deltas };
}
const base = {
  stake: '100',
  feesEnabled: false,
  initialBalances: { [a]: '100', [b]: '100' },
  funding: [a, b],
};
const stake = toStroops(base.stake);
const refund = { [a]: '0', [b]: '0' };
export const ESCROW_SCENARIO_VECTORS: EscrowScenarioVector[] = [
  {
    ...base,
    name: 'win_a_fees_disabled',
    outcome: 'win',
    winnerId: a,
    expectedDeltas: { [a]: stake, [b]: '-' + stake },
  },
  {
    ...base,
    name: 'win_b_fees_disabled',
    outcome: 'win',
    winnerId: b,
    expectedDeltas: { [b]: stake, [a]: '-' + stake },
  },
  {
    ...base,
    name: 'draw_refund_fees_disabled',
    outcome: 'draw',
    expectedDeltas: refund,
  },
  {
    ...base,
    name: 'one_sided_funding_refund_fees_disabled',
    funding: [a],
    outcome: 'draw',
    expectedDeltas: refund,
  },
];
