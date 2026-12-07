import { devicePlatformOf, evaluateCountries, evaluateDevicePlatforms, countryOf } from './device-match.js';
import { evaluateIpRanges } from './ip-match.js';
import { evaluateTimeWindow } from './time-window.js';

/**
 * A rule that says Windows sign-in (Kerberos) may be tried for a request.
 *
 * Stored in `AuthPolicyRule` with `outcome = 'kerberos'`, beside the
 * authorization rules so an administrator reads one ordered list, but loaded
 * into its own type like a federate rule. It decides only whether the sign-in
 * page asks the browser for a ticket: the browser answers with a Negotiate
 * header, or shows a credential prompt if it is not set up for the site, which
 * is why these rules are usually limited to the office's own networks.
 *
 * It authorizes nothing. A ticket that verifies is a first factor, and the
 * authorization rules then decide in `authorize()`, second factor included.
 *
 * Its conditions are the ones knowable before anybody is identified. Group and
 * contract conditions are refused at save time, as on a federate rule.
 */
export interface NegotiateRule {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  applicationIds: string[];
  ipRanges: string[];
  devicePlatforms: string[];
  countries: string[];
  daysOfWeek: number[];
  startMinute: number | null;
  endMinute: number | null;
  timezone: string | null;
}

export interface NegotiateContext {
  applicationId: string | null;
  sourceIp: string | null;
  userAgent: string | null;
  countryHeader: string | null;
  now: Date;
}

export interface NegotiateDecision {
  ruleId: string;
  ruleName: string;
}

/**
 * The first enabled rule whose conditions all hold, or null.
 *
 * **An undecidable condition means no match**, as for routing: a missing user
 * agent or country header, an address that does not parse. Not matching
 * leaves the person on the ordinary sign-in page, which is always safe;
 * matching wrongly shows somebody outside the office a browser credential
 * prompt.
 */
export function evaluateNegotiate(
  rules: NegotiateRule[],
  context: NegotiateContext,
): NegotiateDecision | null {
  const platform = devicePlatformOf(context.userAgent);
  const country = countryOf(context.countryHeader);
  const ordered = [...rules].filter((r) => r.enabled).sort((a, b) => a.position - b.position);
  for (const rule of ordered) {
    if (rule.applicationIds.length > 0) {
      if (context.applicationId === null || !rule.applicationIds.includes(context.applicationId)) continue;
    }
    if (evaluateIpRanges(context.sourceIp, rule.ipRanges) !== 'match') continue;
    if (evaluateDevicePlatforms(platform, rule.devicePlatforms) !== 'match') continue;
    if (evaluateCountries(country, rule.countries) !== 'match') continue;
    if (evaluateTimeWindow(rule, context.now) !== 'match') continue;
    return { ruleId: rule.id, ruleName: rule.name };
  }
  return null;
}
