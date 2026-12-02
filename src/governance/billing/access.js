/**
 * Billing of Control Tower's governance agents. They are their own AI app ('governance'): own subscription, wallet, plans and
 * usage, nothing billed to Nova. The wallet and subscription mechanics are the hub's (apps/).
 */
import { checkAppAccess, capExistingCompanies } from '../../apps/subscriptions.js';

export const GOVERNANCE_APP = 'governance';

/**
 * Why the company may not run a governance model call right now, or null when it may. Fails closed: a call that cannot be
 * checked would be free usage.
 * @param {string} companyId
 * @param {{ check?: typeof checkAppAccess }} [deps] injectable for tests
 * @returns {Promise<null | { reason: string, message: string }>}
 */
export async function governanceCreditBlock(companyId, { check = checkAppAccess } = {}) {
  try {
    const access = await check(companyId, GOVERNANCE_APP);
    return access.allowed ? null : { reason: access.reason, message: access.message };
  } catch (error) {
    console.error('⚠️  Control Tower credit check failed:', error?.message || error);
    return { reason: 'unavailable', message: 'Control Tower credit could not be checked. Run the check again shortly.' };
  }
}

export const capExistingGovernanceCompanies = (deps) => capExistingCompanies(GOVERNANCE_APP, deps);
