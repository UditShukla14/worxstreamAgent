/**
 * Policy and rule checks (verdicts, alerts, Vigil) are switched off for now; new estimates are only tagged.
 * Set GOVERNANCE_POLICY_CHECKS=on to bring them back.
 */
export const policyChecksEnabled = () => String(process.env.GOVERNANCE_POLICY_CHECKS || '').trim().toLowerCase() === 'on';
